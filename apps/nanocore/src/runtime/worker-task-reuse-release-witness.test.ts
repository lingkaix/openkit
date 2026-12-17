// openkit-test-platform: posix

/**
 * Witness for the Task/Sandbox reuse boundary in docs/core/sandbox.md:127 and
 * docs/core/work-model.md:221.
 *
 * Expected failure before the first run (V-3): the deciding reusable-participant case fails at its
 * deciding assertion because releaseTerminalAttempt calls cleanupSession with wholeSandbox: true
 * after a normally completed standalone Task Turn.
 *
 * W-12: the fixture follows the closeout order modeled by turn-executor-factory.test.ts
 * (terminal publication, release, Core fence, Workspace release acknowledgement), reduced to the
 * deciding release closeout boundary.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
  type WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { describe, expect, it, vi } from 'vitest';
import type { FsStore } from '../lib/store.js';
import {
  type CoreDb,
  openBootVerifiedWorkspaceDb,
  readDataRootDeploymentId,
  type WorkspaceDb,
} from '../storage/db.js';
import { readWorkspaceTaskForTurn } from '../storage/workspace-task-native.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedResidentWorker,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testHarnessJoin } from '../test-support/nanohost-harness.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { createTestHarnessOnReadySandbox } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, createTestStore, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  acceptSchedulerExecutionObservation,
  recordSchedulerExecutionOperation,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { openNanoHostHarnessHandle } from './nanohost-harness.js';
import { recordWorkerRuntimeProvenanceEvidence } from './runtime-evidence.js';
import {
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
  workerBackendLineageFromRuntimeImage,
} from './worker-backend-sessions.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import {
  endWorkerTurnJournalStep,
  prepareWorkerTurnJournalIntents,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';
import { workerTurnTerminalPublication } from './worker-turn-failure.js';

const COMPLETED_AT = '2026-07-15T00:00:03.000Z';
const ATTEMPT_CLOCK = '2026-07-15T00:00:02.000Z';

class CloseoutWitnessBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public readonly cleanupSession = vi.fn(async () => undefined);

  public constructor(
    private readonly physical: {
      readonly backendSessionId: string;
      readonly deploymentId: string;
      readonly runtimeTargetId: string;
    }
  ) {}

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: this.physical.backendSessionId,
      deploymentId: this.physical.deploymentId,
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: this.physical.runtimeTargetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
  }
  public readonly release = vi.fn(
    async (input: Parameters<WorkerGovernanceBackend['release']>[0]) => {
      const { proof: _proof, ...correlation } = input;
      return {
        ...correlation,
        state: 'released' as const,
        fenceRef: `sha256:${'f'.repeat(64)}`,
      };
    }
  );

  public async submit(): Promise<never> {
    throw new Error('The release-closeout witness starts after submission.');
  }

  public async inspect() {
    return null;
  }

  public async cancel(): Promise<never> {
    throw new Error('The release-closeout witness does not cancel its completed Turn.');
  }

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell' as const,
      version: '0.0.63',
    };
  }

  public async validatePackage() {
    return [];
  }

  public async materialize(): Promise<never> {
    throw new Error('The release-closeout witness starts after materialization.');
  }

  public async prepareLaunch(): Promise<void> {}

  public async update() {
    return [];
  }

  public async collectEvidence() {
    return [];
  }

  public async collectTranscript(): Promise<never> {
    throw new Error('The release-closeout witness starts after transcript collection.');
  }

  public async collectWorkspaceChanges() {
    return [];
  }
}

function withOneShotCredential(environmentPackage: AgentEnvironmentPackage) {
  return AgentEnvironmentPackageSchema.parse({
    ...environmentPackage,
    credentials: {
      ...environmentPackage.credentials,
      declarations: [
        {
          id: 'one_shot_runtime_token',
          vaultGrantId: testEntityId('grant', 'task-reuse-one-shot'),
          visibility: 'runtime-env',
          targetEnvVarName: 'ONE_SHOT_RUNTIME_TOKEN',
        },
      ],
    },
  });
}

async function createCompletedStandaloneTaskCloseout(options: { oneShotCredential: boolean }) {
  const label = options.oneShotCredential ? 'control' : 'witness';
  const dataRoot = mkdtempSync(join(tmpdir(), `openkit-task-reuse-${label}-`));
  const coreDb: CoreDb = createTestCoreDb(dataRoot);
  const ownerUserId = ensureLocalUser(coreDb);
  const nanoHostStorage = (await openAdmittedTestNanoHost(coreDb)).value;
  const store = createTestStore({ dataRoot });
  const workspace = await store.createWorkspace(`Task reuse ${label}`);
  const workspaceId = workspace.id;
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
  const actor = { kind: 'user' as const, id: ownerUserId };
  const threadId = testEntityId('th', `task-reuse-${label}`);
  await store.createThread(workspaceId, 'Standalone Task reuse witness', threadId);
  const workspaceDb: WorkspaceDb = openBootVerifiedWorkspaceDb(dataRoot, workspaceId);
  const environmentPackage = await recordTestAgentEnvironmentPackage(workspaceDb, {
    suffix: `task_reuse_${label}`,
    triggerActor: actor,
    workspaceInputIds: [],
    threadId,
    ...(options.oneShotCredential ? { configurePackage: withOneShotCredential } : {}),
  });
  const { launchId, turnId } = environmentPackage.scope;
  const turnInput = `Complete the ${label} standalone Task.`;
  const turn = await store.createTurn(workspaceId, threadId, turnInput, actor, null, {
    turnId,
    status: 'pending',
    agentId: environmentPackage.agent.agentId,
    executorKind: 'worker',
  });

  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue-task-reuse-${label}`,
    requestId: environmentPackage.scope.requestId ?? `request-${label}`,
    threadId,
    turnId,
    workspaceId,
    text: turnInput,
    triggerActor: actor,
    requestedAgentId: environmentPackage.agent.agentId,
    now: () => ATTEMPT_CLOCK,
  });
  const sandboxRuntimeId = testEntityId('sbxi', `task-reuse-sandbox-${label}`);
  const sandboxBindingRef = `sandbox-binding-task-reuse-${label}`;
  const prepared = recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', `task-reuse-${label}`),
    launchId,
    inputRef: environmentPackage.snapshotId,
    bindingRef: sandboxBindingRef,
    now: () => ATTEMPT_CLOCK,
  });
  const journalIntents = await prepareWorkerTurnJournalIntents(
    workspaceDb,
    environmentPackage,
    prepared,
    null
  );
  await store.updateTurn(turn.id, { status: 'running' }, { journalIntents });
  const [materialize] = journalIntents;
  if (!materialize) throw new Error('Witness fixture lacks its materialization obligation.');

  const target = await recordTestNativeRuntimeTarget(coreDb, `target_task_reuse_${label}`);
  if (!target.physicalEpoch) throw new Error('Witness fixture requires a ready physical Epoch.');
  const harnessInstanceId = `harness-task-reuse-${label}`;
  // The fixture dispatches with the real clock; fixed historical scheduler clocks would expire it.
  const nativeClock = new Date().toISOString();
  await createTestHarnessOnReadySandbox(
    coreDb,
    nanoHostStorage.owner,
    {
      maxActiveTurns: 20,
      adapterId: 'codex',
      adapterVersion: 'test',
      harnessBindingRef: `harness-binding-task-reuse-${label}`,
      harnessCompatibilityKey: 'b'.repeat(64),
      harnessInstanceId,
      imageDigest: `sha256:${'f'.repeat(64)}`,
      originPhysicalEpoch: target.physicalEpoch,
      sandboxBindingRef,
      sandboxCompatibilityKey: 'c'.repeat(64),
      // idleSession is an existing test-support fixture keyed to this exact integration ref.
      sandboxIntegrationBindingRef: 'integration-binding-deletion-idle',
      sandboxRuntimeId,
      runtimeTargetId: target.targetId,
      timestamp: nativeClock,
    },
    {
      workspaceId,
      threadId,
      responsibleUserId: ownerUserId,
      launchId,
      layout: {
        family: 'fixture',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
    }
  );
  const backend = new CloseoutWitnessBackend({
    backendSessionId: sandboxRuntimeId,
    deploymentId: readDataRootDeploymentId(dataRoot),
    runtimeTargetId: target.targetId,
  });
  await recordWorkerBackendSessionMaterializing(coreDb, {
    backendLineage: workerBackendLineageFromRuntimeImage(
      environmentPackage.runtime.image,
      environmentPackage.runtime.environment?.imageDigest
    ),
    backendVersion: '0.0.63',
    identity: backend.planSession(environmentPackage),
    lineage: { threadId, turnId, workspaceId },
    now: () => ATTEMPT_CLOCK,
    sandboxBindingRef,
  });
  await endWorkerTurnJournalStep(store, workspaceDb, materialize, 'completed');
  await transitionWorkerBackendSessionState(coreDb, {
    fromState: 'materializing',
    attemptId: prepared.attemptId,
    now: () => ATTEMPT_CLOCK,
    toState: 'materialized',
  });
  const binding = {
    bindingCompatibilityKey: 'd'.repeat(64),
    launchId,
    harnessHandleId: `harness-handle-task-reuse-${label}`,
    effectiveSetupGeneration: 1,
    harnessInstanceId,
    threadId,
    workspaceId,
  };
  await openNanoHostHarnessHandle(nanoHostStorage.owner, { ...binding, timestamp: nativeClock });
  const { harnessInstanceId: handleHarnessInstanceId, ...sessionOpen } = binding;
  const openCommand = sandboxFixture(coreDb)('idleSession', {
    dataRoot,
    queued: {
      body: { ...sessionOpen, adapterId: 'codex', resume: null },
      harnessInstanceId: handleHarnessInstanceId,
      operation: 'session.open',
      timestamp: nativeClock,
    },
    claim: testHarnessJoin({
      ...binding,
      agentId: environmentPackage.agent.agentId,
      sandboxRuntimeId,
      timestamp: nativeClock,
      harnessSequence: 1,
      originalLaunchRef: `resident-open-${turnId}`,
      turnId,
      attemptId: prepared.attemptId,
    }),
  });
  if (!openCommand) throw new Error('Witness fixture cannot prove its resident session.open.');
  const submitted = recordSchedulerExecutionOperation(coreDb, {
    attemptId: prepared.attemptId,
    operationId: `turn.start.${turnId}`,
    submission: true,
    now: () => ATTEMPT_CLOCK,
  });
  const accepted = acceptSchedulerExecutionObservation(coreDb, {
    ...schedulerExecutionCorrelation(submitted),
    disposition: 'accepted',
    execution: 'terminal',
    fenceRef: null,
    outcomeRef: `turn:${turnId}:completed`,
  });
  if (!accepted) throw new Error('Witness fixture cannot retain its accepted terminal operation.');

  recordWorkerRuntimeProvenanceEvidence(workspaceDb, {
    packageSnapshotId: environmentPackage.snapshotId,
    policyDigest: `sha256:${'a'.repeat(64)}`,
    workspaceId,
    threadId,
    turnId,
    launchId,
    backendType: 'openshell',
    backendVersion: '0.0.63',
    placement: 'local',
    summary: 'Worker runtime provenance complete for the release-closeout witness.',
    evidenceBundleIds: [],
    contentDigests: [`sha256:${'b'.repeat(64)}`],
    outcome: 'succeeded',
    collectedAt: COMPLETED_AT,
  });
  const publication = await workerTurnTerminalPublication(
    workspaceDb,
    turnId,
    'completed',
    accepted.attemptId
  );
  await store.completeTurn(
    turnId,
    { status: 'completed', completedAt: COMPLETED_AT, error: null },
    { ...publication, stopReason: 'completed' }
  );
  const task = readWorkspaceTaskForTurn(dataRoot, workspaceId, turnId);
  expect(task).toMatchObject({
    parent: { kind: 'standalone' },
    state: 'Stopping',
    target_terminal: 'Completed',
    terminalReason: 'completed',
  });
  // The admitted open/accepting Harness owns this exact ready digest; its member remains clean.
  expect(await readAdmittedResidentWorker(coreDb, { workspaceId, threadId })).toMatchObject({
    state: 'claimed',
    incarnationId: sandboxRuntimeId,
    turnId,
    runId: accepted.attemptId,
    occupiedTurnId: null,
    environmentPackageSnapshotId: environmentPackage.snapshotId,
    nativeHandleDigest: 'a'.repeat(64),
  });

  const executor = new WorkerGovernanceTurnExecutor({ backend, coreDb });
  return {
    accepted,
    backend,
    coreDb,
    dataRoot,
    environmentPackage,
    executor,
    store,
    workspaceDb,
    async dispose() {
      await disposeTestStore(dataRoot, workspaceDb, coreDb);
    },
    async release() {
      await (
        executor as unknown as {
          releaseTerminalAttempt(
            store: FsStore,
            attemptId: string,
            environmentPackage: AgentEnvironmentPackage
          ): Promise<void>;
        }
      ).releaseTerminalAttempt(store, accepted.attemptId, environmentPackage);
    },
  };
}

describe('standalone Task release closeout Sandbox reuse witness', () => {
  it('does not request a whole-Sandbox live stop after a normally completed reusable participant', async () => {
    const fixture = await createCompletedStandaloneTaskCloseout({ oneShotCredential: false });
    try {
      expect(fixture.environmentPackage.credentials.declarations).toEqual([]);
      await fixture.release();
      expect(fixture.backend.release).toHaveBeenCalledWith(
        expect.objectContaining({
          attemptId: fixture.accepted.attemptId,
          proof: expect.objectContaining({
            terminalHandoff: true,
            output: true,
            evidence: true,
            outsideWorkspaceCollection: true,
            integrationDrain: true,
            routesRevoked: true,
          }),
        })
      );
      // docs/core/sandbox.md:127: a normal participant close and a normal Turn close do not
      // require Sandbox deletion. docs/core/work-model.md:221: a later message or outcome
      // continues the same Task on a new Turn. This completed standalone first Turn therefore
      // releases its participant without a whole-Sandbox live stop.
      expect(fixture.backend.cleanupSession).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ failedCloseout: false, wholeSandbox: true })
      );
    } finally {
      await fixture.dispose();
    }
  }, 30_000);

  it('still requires a whole-Sandbox stop for a credential-exposed one-shot participant', async () => {
    const fixture = await createCompletedStandaloneTaskCloseout({ oneShotCredential: true });
    try {
      expect(fixture.environmentPackage.credentials.declarations).toHaveLength(1);
      await fixture.release();
      // docs/core/vault.md:93: unknown exposure counts as exposed, an exposed Sandbox is not
      // reused warm, and the runtime owner refuses a credential-dependent launch when it cannot
      // enforce one-shot isolation. This completed credential-declaring Turn has no receipt that
      // proves mediated or ended exposure.
      expect(fixture.backend.cleanupSession).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ failedCloseout: false, wholeSandbox: true })
      );
    } finally {
      await fixture.dispose();
    }
  }, 30_000);
});
