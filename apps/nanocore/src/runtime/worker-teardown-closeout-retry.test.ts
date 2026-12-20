// Contract: docs/core/fault-tolerance.md and apps/nanocore/src/storage/worker-backend-session-codecs.ts:
// backend sessions carry a canonical sbxi_ incarnation throughout; teardown failure retains pending
// Workspace handles without teardown evidence, and closeout retry refuses without repeating an unknown cleanup effect.
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentEnvironmentPackage,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { hasCoreExecutionStep } from '../storage/control-store-read-metadata.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { listBackendWorkspaceHandles } from '../storage/workspace-handoff-read.js';
import {
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { seedTestNanoHostWorkerLaunch } from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import { listWorkspaceRuntimeEvidence } from './runtime-evidence.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from './worker-storage-bindings.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const DEMO_THREAD_ID = 'th_00000000-0000-7000-8000-000000000001';

function sessionWorkspaceInputTarget(
  environmentPackage: AgentEnvironmentPackage,
  inputId: string
): string {
  const openkit = environmentPackage.extensions.openkit as
    | {
        sessionWorkspace?: {
          layout: { slots: Array<{ id: string; path: string }> };
          materialization: { inputs: Array<{ inputId: string; slotId: string }> };
        };
      }
    | undefined;
  const slotId = openkit?.sessionWorkspace?.materialization.inputs.find(
    (input) => input.inputId === inputId
  )?.slotId;
  const path = openkit?.sessionWorkspace?.layout.slots.find((slot) => slot.id === slotId)?.path;
  if (!path) throw new Error(`session workspace target missing for input: ${inputId}`);
  return path;
}

function remoteGitInputFixture() {
  const commit = 'a'.repeat(40);
  return {
    workspaceRoots: [
      {
        id: 'repo',
        access: 'read-write' as const,
        sourceKind: 'remote-git' as const,
        sourceCommit: commit,
        workerPath: '/workspace/openkit',
      },
    ],
    workspaceSourceRefs: { repo: 'repo' },
    workspaceDataSourceCatalog: {
      schemaVersion: 1 as const,
      sources: [
        {
          id: 'repo',
          displayName: 'Repository',
          kind: 'git' as const,
          locator: { commit, url: 'https://example.invalid/repo.git' },
          access: 'read-write' as const,
          allowedSlotKinds: ['worktree' as const],
          sensitivity: 'internal' as const,
          status: 'active' as const,
        },
      ],
    },
  };
}

class TeardownRetryTestBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public readonly calls: string[] = [];
  public failTeardown = false;
  public teardownFailuresRemaining = 0;
  public lastPackage: AgentEnvironmentPackage | null = null;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  public readonly canonicalFinals = new Map<string, string>();
  public onCollectTranscript: (() => Promise<void>) | null = null;

  public constructor(private readonly sandboxIncarnationId: string) {}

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
      backendSessionId: this.sandboxIncarnationId,
      deploymentId: 'deployment_teardown_retry',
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
    this.calls.push('materialize');
    this.lastPackage = environmentPackage;
    this.lastContext = context ?? null;
    return {
      retainedStorage: {
        attachmentGeneration: 1,
        storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
        workSlotRef: workerStorageDefaultWorkSlotRef(
          environmentPackage.scope.workspaceId,
          environmentPackage.scope.threadId
        ),
      },
      backendKind: 'openshell' as const,
      command: {
        argv: environmentPackage.runtime.command.argv,
        workingDirectory: environmentPackage.runtime.command.workingDirectory,
      },
      controlMode: environmentPackage.control.mode,
      packageId: environmentPackage.packageId,
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
      sandbox: {
        name: this.sandboxIncarnationId,
        source: 'openkit/worker-codex:dev',
        state: 'created' as const,
      },
      workspaceInputs: environmentPackage.workspace.inputs.map((input) => ({
        access: input.access,
        id: input.id,
        kind: input.kind,
        target: sessionWorkspaceInputTarget(environmentPackage, input.id),
      })),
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
    this.calls.push('submit');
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
    this.calls.push('collectEvidence');
    return [];
  }

  public async collectWorkspaceChanges() {
    this.calls.push('collectWorkspaceChanges');
    return [];
  }

  public async collectTranscript() {
    this.calls.push('collectTranscript');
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
          text: 'Governed worker completed the task.',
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

  public async cleanupSession(): Promise<void> {
    this.calls.push('cleanupSession');
    if (this.teardownFailuresRemaining > 0) {
      this.teardownFailuresRemaining -= 1;
      throw new Error('teardown failed');
    }
    if (this.failTeardown) throw new Error('teardown failed');
  }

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

async function setupTeardownFixture(options: {
  readonly prefix: string;
  readonly prompt: string;
  readonly launchId: string;
  readonly requestId: string;
  readonly sandboxIncarnationId: string;
  readonly attemptAt: string;
  readonly now: () => string;
  readonly targetAllocationAt: string;
  readonly targetReadyAt: string;
}) {
  const dataRoot = mkdtempSync(join(tmpdir(), options.prefix));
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
    options.prompt,
    { kind: 'user', id: userId },
    null,
    { agentId: 'agent_codex_host', executorKind: 'worker' }
  );
  const attemptId = testEntityId('attempt', `lease_${turn.id}`);
  const packageSnapshotId = `aepsnap_${turn.id}_${options.launchId}`;
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  const agentSetup = createTestAgentSetup();
  const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
    deploymentId: 'deployment_teardown_retry',
    identityId: 'identity_teardown_retry',
    allocationAt: options.targetAllocationAt,
    readyAt: options.targetReadyAt,
  });
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue_${turn.id}`,
    requestId: options.requestId,
    requestedAgentId: 'agent_codex_host',
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: DEMO_THREAD_ID,
    turnId: turn.id,
    text: options.prompt,
    triggerActor: turn.triggerActor,
    now: () => options.attemptAt,
  });
  await withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID, listMembers: true },
    () =>
      recordTestExecutionAttempt(coreDb, {
        entry,
        attemptId,
        launchId: options.launchId,
        inputRef: packageSnapshotId,
        bindingRef: sandboxBindingRef,
        now: () => options.attemptAt,
      })
  );
  const sourceFixture = remoteGitInputFixture();
  const baseConfiguration = loadRuntimeConfig(dataRoot);
  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...baseConfiguration,
    dataRoot,
    workspaceDataSourceCatalogs: [
      { workspaceId: DEMO_WORKSPACE_ID, catalog: sourceFixture.workspaceDataSourceCatalog },
    ],
  });
  const backend = new TeardownRetryTestBackend(options.sandboxIncarnationId);
  const executor = new WorkerGovernanceTurnExecutor({
    fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
    backend,
    coreDb,
    createLaunchId: () => options.launchId,
    environmentBackend: { kind: 'openshell' },
    now: options.now,
    readRuntimeConfig: () => configuration,
    readNanoHostEnvironment: nativeStorage.value.owner.readSnapshot,
    commitNanoHostCloseout: nativeStorage.value.owner.classifyRecovery,
    async admitNanoHostSubmission({ attemptId: subAttemptId, observedAt = options.now() }) {
      const attempt = requireSchedulerExecutionAttempt(coreDb, subAttemptId);
      if (readRetainedNanoHostSubmission(coreDb, subAttemptId))
        return { state: 'inspect-original', attempt };
      const anchor = await readAdmittedBackendSession(coreDb, subAttemptId);
      if (!anchor || anchor.workspaceHandoffState !== 'complete')
        throw new Error('The modeled Worker has no exact admitted materialization.');
      const decision = await nativeStorage.value.owner.firstSubmission({
        attemptId: subAttemptId,
        observedAt,
      });
      if (decision.state !== 'admitted-now') return decision;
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
      const acceptedAt = options.now();
      const terminalData = { status: 'completed' as const, stopReason: 'completed' as const };
      await nativeStorage.value.owner.workerControlFinalStatus({
        lineage,
        sandboxBindingRef: original.lease.grant.bindingRef,
        tokenHash: 'a'.repeat(64),
        payload: {
          terminalData,
          acceptedAt,
          eventAcceptedAt: acceptedAt,
          sequence: 1,
        },
      });
      const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [lineage]);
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

  return {
    dataRoot,
    coreDb,
    store,
    turn,
    attemptId,
    sandboxBindingRef,
    agentSetup,
    backend,
    executor,
  };
}

describe('Worker teardown failure and closeout retry', () => {
  it('keeps workspace handles pending and omits teardown evidence when cleanup fails', async () => {
    const launchId = testEntityId('launch', 'as_teardown_fail_1');
    const sandboxIncarnationId = testEntityId('sbxi', 'teardown_fail_1');
    const f = await setupTeardownFixture({
      prefix: 'openkit-governance-teardown-fail-',
      prompt: 'Run in OpenShell',
      launchId,
      requestId: '00000000-0000-4000-8000-000000000205',
      sandboxIncarnationId,
      attemptAt: '2026-06-15T23:59:59.000Z',
      now: () => '2026-06-16T00:00:00.000Z',
      targetAllocationAt: '2026-06-15T23:59:57.000Z',
      targetReadyAt: '2026-06-15T23:59:58.000Z',
    });
    f.backend.failTeardown = true;

    try {
      await expect(
        f.executor.startTurn(f.store, f.turn.id, 'Run in OpenShell', {
          attemptId: f.attemptId,
          launchId,
          sandboxBindingRef: f.sandboxBindingRef,
          agentSetup: f.agentSetup,
          requestId: '00000000-0000-4000-8000-000000000205',
          triggerActor: f.turn.triggerActor,
          ...remoteGitInputFixture(),
        })
      ).rejects.toThrow('teardown failed');

      const workspaceDb = createTestWorkspaceDb(f.dataRoot, DEMO_WORKSPACE_ID);
      try {
        expect(listBackendWorkspaceHandles(workspaceDb, DEMO_WORKSPACE_ID)).toEqual([
          expect.objectContaining({
            cleanupStatus: 'pending',
            workerSessionId: sandboxIncarnationId,
          }),
        ]);
        expect(
          listWorkspaceRuntimeEvidence(workspaceDb, DEMO_WORKSPACE_ID).filter(
            (record) => record.phase === 'teardown'
          )
        ).toEqual([]);
      } finally {
        closeTestCoreDb(workspaceDb);
      }
    } finally {
      await disposeTestStore(f.dataRoot);
      closeTestCoreDb(f.coreDb);
    }
  });

  it('retries teardown closeout through the original owner without repeating an unknown effect', async () => {
    const launchId = testEntityId('launch', 'as_teardown_retry_1');
    const sandboxIncarnationId = testEntityId('sbxi', 'teardown_retry_1');
    const now = new Date();
    const attemptAt = now.toISOString();
    const f = await setupTeardownFixture({
      prefix: 'openkit-governance-teardown-retry-',
      prompt: 'Retry OpenShell teardown',
      launchId,
      requestId: '00000000-0000-4000-8000-000000000206',
      sandboxIncarnationId,
      attemptAt,
      now: () => new Date().toISOString(),
      targetAllocationAt: new Date(now.getTime() - 2_000).toISOString(),
      targetReadyAt: new Date(now.getTime() - 1_000).toISOString(),
    });
    f.backend.teardownFailuresRemaining = 1;

    const coreJournal = createExecutionStepJournalReader(f.coreDb, { kind: 'server' });
    const readFinal = async () =>
      (
        await readAdmittedNanoHostNamed(f.coreDb, 'nanohost.core-final-readback', [
          f.attemptId,
          null,
        ])
      ).readback;
    const readExclusions = async (executionId: string) =>
      (await coreJournal.readExecution({ owner: { kind: 'server' }, executionId })).exclusionRefs;
    const terminalEvents = () =>
      f.store.getTurnEvents(f.turn.id).filter((event) => event.event === 'turn.completed');

    let capturedOriginal:
      | {
          final: NonNullable<Awaited<ReturnType<typeof readFinal>>>;
          attempt: ReturnType<typeof requireSchedulerExecutionAttempt>;
          executionId: string;
          exclusions: readonly string[];
        }
      | undefined;

    f.backend.onCollectTranscript = vi.fn(async () => {
      if (capturedOriginal) return;
      const final = await readFinal();
      if (final?.state !== 'settled') throw new Error('Closeout fault has no accepted final.');
      expect(final.terminalData).toMatchObject({ status: 'completed', stopReason: 'completed' });
      const executionId = final.grant.execution.executionId;
      const exclusions = await readExclusions(executionId);
      expect(exclusions.length).toBeGreaterThan(0);
      capturedOriginal = {
        final,
        attempt: requireSchedulerExecutionAttempt(f.coreDb, f.attemptId),
        executionId,
        exclusions,
      };
    });

    const expectHeld = async () => {
      if (!capturedOriginal)
        throw new Error('Closeout did not read the original accepted evidence.');
      const { final, attempt, executionId, exclusions } = capturedOriginal;
      expect(await readFinal()).toEqual(final);
      expect(requireSchedulerExecutionAttempt(f.coreDb, f.attemptId)).toMatchObject({
        attemptId: attempt.attemptId,
        queueEntryId: attempt.queueEntryId,
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        launchId: attempt.launchId,
        bindingRef: attempt.bindingRef,
        inputRef: attempt.inputRef,
        operationId: attempt.operationId,
        phase: 'closing',
        fenceRef: null,
      });
      expect(await readExclusions(executionId)).toEqual(exclusions);
      expect(terminalEvents()).toHaveLength(0);
      expect(hasCoreExecutionStep(f.coreDb, executionId, 'worker-terminal-release')).toBe(false);
    };

    try {
      await expect(
        f.executor.startTurn(f.store, f.turn.id, 'Retry OpenShell teardown', {
          attemptId: f.attemptId,
          launchId,
          sandboxBindingRef: f.sandboxBindingRef,
          agentSetup: f.agentSetup,
          requestId: '00000000-0000-4000-8000-000000000206',
          triggerActor: f.turn.triggerActor,
          ...remoteGitInputFixture(),
        })
      ).rejects.toThrow('teardown failed');

      expect(f.executor.isTurnExecutionActive(f.turn.id)).toBe(false);
      await expectHeld();
      expect(f.backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      const running = f.store.getTurnById(f.turn.id);
      expect(running.status).toBe('running');

      const readOriginal = async () => ({
        final: await readFinal(),
        session: await readAdmittedBackendSession(f.coreDb, f.attemptId),
      });
      const original = await readOriginal();
      expect(original.final?.state).toBe('settled');
      expect(original.session).toMatchObject({ state: 'cleanup-failed', physicalCleanedAt: null });

      await expect(
        f.executor.resumeAcceptedFinalStatus(
          f.store,
          f.backend.lastPackage!,
          original.session!,
          original.final!
        )
      ).rejects.toThrow('Admitted NanoHost cleanup requires recovery');

      expect(await readOriginal()).toEqual(original);
      expect(f.store.getTurnById(f.turn.id)).toEqual(running);
      await expectHeld();
      expect(f.backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);

      const workspaceDb = createTestWorkspaceDb(f.dataRoot, original.session!.workspaceId);
      try {
        expect(listBackendWorkspaceHandles(workspaceDb, original.session!.workspaceId)).toEqual([
          expect.objectContaining({
            cleanupStatus: 'pending',
            workerSessionId: sandboxIncarnationId,
          }),
        ]);
        expect(
          listWorkspaceRuntimeEvidence(workspaceDb, original.session!.workspaceId).filter(
            (record) => record.phase === 'teardown'
          )
        ).toEqual([]);
      } finally {
        closeTestCoreDb(workspaceDb);
      }
    } finally {
      await disposeTestStore(f.dataRoot);
      closeTestCoreDb(f.coreDb);
    }
  });
});
