import { createHash } from 'node:crypto';
import type {
  AgentEnvironmentPackage,
  AgentEnvironmentValidationDiagnostic,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import { type ActorRef, deriveEntityId, workspaceIdForOwner } from '@openkit/protocol';
import {
  buildWorkerCanonicalTerminalEventRecord,
  type WorkerLineage,
} from '@openkit/worker-protocol';
import { expect, vi } from 'vitest';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import * as snapshotLedger from '../runtime/aep-snapshot-ledger.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import type { ExecutionBackendCorrelation } from '../runtime/execution-backend.js';
import { createExecutionStepJournalReader } from '../runtime/execution-journal.js';
import { commandInputHash, type IdempotentCommandReceipt } from '../runtime/idempotent-command.js';
import {
  WORKER_ARTIFACT_COLLECTION_INVALID,
  WORKER_ARTIFACT_RECOVERY_REQUIRED,
  type WorkerGovernanceBackend,
  type WorkerGovernanceEvidenceRecord,
  type WorkerGovernanceMaterializationRecord,
  type WorkerGovernanceWorkspaceChangeRecord,
} from '../runtime/worker-governance-backend.js';
import {
  WorkerGovernanceTurnExecutor,
  type WorkerGovernanceTurnExecutorOptions,
} from '../runtime/worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-bindings.js';
import type { WorkerTranscriptPayload } from '../runtime/worker-transcript.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import type { CoreDb, WorkspaceDb } from '../storage/db.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import { readThreadResumeProof } from '../storage/work-turn-admission-read.js';
import { readAdmittedBackendSession, readAdmittedNanoHostNamed } from './admitted-nanohost.js';
import { createTestAgentSetup } from './agent-environment.js';
import { testEntityId } from './entity-ids.js';
import { recordTestExecutionAttempt } from './execution-attempt.js';
import { FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID } from './local-user.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
} from './nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from './native-environment.js';
import { createNativeCommandTurn } from './native-task-admission.js';
import { resolveAgentEnvironmentPackage } from './prepared-agent-environment.js';
import { createTestQueueEntry } from './scheduler-admissions.js';
import { closeTestCoreDb, createTestWorkspaceDb } from './store.js';
import { admitTestThreadRun } from './thread-session-report.js';

export const DEFAULT_WORKER_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
export const DEFAULT_WORKER_THREAD_ID = 'th_00000000-0000-7000-8000-000000000001';

/** Opens the migrated default workspace database used by worker governance fixtures. */
export function openTestWorkspaceDb(
  coreDb: CoreDb,
  workspaceId = DEFAULT_WORKER_WORKSPACE_ID
): WorkspaceDb {
  const workspaceDb = createTestWorkspaceDb(coreDb.dataRoot, workspaceId);
  applyScopedMigrations(workspaceDb);
  return workspaceDb;
}

/** Computes one canonical prefixed SHA-256 digest. */
export function turnRuntimeSha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Builds authoritative runtime provenance lineage from a materialized AEP. */
export function turnRuntimeLineage(environmentPackage: AgentEnvironmentPackage): WorkerLineage {
  return {
    launchId: environmentPackage.scope.launchId,
    packageSnapshotId: environmentPackage.snapshotId,
    requestId: environmentPackage.scope.requestId ?? null,
    threadId: environmentPackage.scope.threadId,
    turnId: environmentPackage.scope.turnId,
    workspaceId: environmentPackage.scope.workspaceId,
  };
}

/** Supplies a supported, credential-free remote source for lifecycle fixtures that need a workspace input. */
export function remoteGitInputFixture() {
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

/** Builds original command facts for the fixture's single native Turn admission. */
export function turnStartFixtureReceipt(
  requestId: string,
  scope: IdempotentCommandReceipt['scope'],
  inputHash: string
): IdempotentCommandReceipt {
  const createdAt = new Date().toISOString();
  return {
    key: commandRequestKey('turn.start', requestId, scope),
    command: 'turn.start',
    requestId,
    scope,
    inputHash,
    responseKind: 'turn',
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  };
}

/** Dispatches the scheduler lease that authorizes one executor fixture. */
export async function recordExecutorAttempt(
  coreDb: CoreDb,
  input: {
    readonly launchId: string;
    readonly packageSnapshotId: string;
    readonly sandboxBindingRef: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly workspaceId?: string;
    readonly requestId?: string;
    readonly turnInput?: string;
    readonly admittedAt?: string;
    readonly triggerActor?: ActorRef;
    readonly serverAdminTokenId?: string;
    readonly useConfiguredRuntimeTarget?: true;
  }
): Promise<void> {
  if (!input.useConfiguredRuntimeTarget) {
    await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
      deploymentId: 'deployment_fake_executor',
      identityId: 'identity_fake_executor',
      allocationAt: '2026-07-15T00:00:00.000Z',
      readyAt: '2026-07-15T00:00:01.000Z',
    });
  }
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: input.triggerActor ?? {
      kind: 'user',
      id: LOCAL_USER_ID,
    },
    ...(input.serverAdminTokenId ? { serverAdminTokenId: input.serverAdminTokenId } : {}),
    profileRef: 'profile_worker',
    queueEntryId: `queue_${input.turnId}`,
    requestId: input.requestId ?? `request:${input.turnId}`,
    requestedAgentId: 'agent_codex_host',
    threadId: input.threadId,
    turnId: input.turnId,
    text: input.turnInput ?? 'Run governed worker',
    workspaceId: input.workspaceId ?? DEFAULT_WORKER_WORKSPACE_ID,
    now: () => input.admittedAt ?? '2026-07-15T00:00:01.000Z',
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', `lease_${input.turnId}`),
    launchId: input.launchId,
    inputRef: input.packageSnapshotId,
    bindingRef: input.sandboxBindingRef,
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => input.admittedAt ?? '2026-07-15T00:00:02.000Z',
  });
}

/**
 * Supplies the precise owner handoff for tests whose external Worker is a model.
 * `completeModeledTurn`: `true` publishes a completed Native final; `'publish'` publishes the terminal
 * data of the case's own modeled `awaitWorkerCompletion` as the Native final.
 */
export async function createAdmittedModeledWorkerExecutor(
  options: WorkerGovernanceTurnExecutorOptions & { coreDb: CoreDb },
  completeModeledTurn: boolean | 'publish' = false,
  admission: 'retained' | 'owner' = 'retained'
) {
  const { coreDb } = options;
  const {
    value: { owner },
  } = await admitTestNativeEnvironmentForRoot(coreDb, createTestAgentSetup().manifest);
  const finals = new Map<string, string>();
  if (completeModeledTurn) {
    const current = options.backend.collectTranscript;
    const implementation =
      (vi.isMockFunction(current) ? current.getMockImplementation() : undefined) ??
      (vi.isMockFunction(current)
        ? (Object.getPrototypeOf(options.backend) as typeof options.backend).collectTranscript
        : current);
    const collect = (...args: Parameters<typeof current>) =>
      implementation.apply(options.backend, args);
    vi.spyOn(options.backend, 'collectTranscript').mockImplementation(async (...args) => {
      const transcript = await collect(...args);
      const final = finals.get(args[0]);
      if (!final) return transcript;
      return {
        ...transcript,
        eventsJsonl: [transcript.eventsJsonl?.trimEnd(), final, '']
          .filter((line) => line !== undefined)
          .join('\n'),
      };
    });
  }
  return new WorkerGovernanceTurnExecutor({
    ...options,
    readNanoHostEnvironment: owner.readSnapshot,
    commitNanoHostCloseout: owner.classifyRecovery,
    ...(completeModeledTurn
      ? {
          async awaitWorkerCompletion(pkg: AgentEnvironmentPackage, attemptId: string) {
            const original = readRetainedNanoHostSubmission(coreDb, attemptId);
            if (!original) throw new Error('Modeled completion has no original Core grant.');
            const lineage = nanoHostWorkerLineage(original);
            const modeled =
              completeModeledTurn === 'publish'
                ? await options.awaitWorkerCompletion!(pkg, attemptId)
                : undefined;
            const acceptedAt = modeled?.acceptedAt ?? options.now?.() ?? new Date().toISOString();
            const terminalData = modeled
              ? {
                  evidenceManifestDigests: {},
                  status: modeled.status,
                  stopReason: modeled.stopReason,
                  ...(modeled.diagnostics ? { diagnostics: { ...modeled.diagnostics } } : {}),
                }
              : ({
                  evidenceManifestDigests: {},
                  status: 'completed',
                  stopReason: 'completed',
                } as const);
            await owner.workerControlFinalStatus({
              lineage,
              sandboxBindingRef: original.lease.grant.bindingRef!,
              tokenHash: 'a'.repeat(64),
              payload: {
                terminalData,
                acceptedAt,
                eventAcceptedAt: acceptedAt,
                sequence: 1,
              },
            });
            const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
              lineage,
            ]);
            if (!accepted) throw new Error('Modeled completion has no acknowledged Native final.');
            finals.set(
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
        }
      : {}),
    async admitNanoHostSubmission({ attemptId, observedAt = new Date().toISOString() }) {
      const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
      if (readRetainedNanoHostSubmission(coreDb, attemptId))
        return { state: 'inspect-original', attempt };
      const anchor = await readAdmittedBackendSession(coreDb, attemptId);
      if (!anchor || anchor.workspaceHandoffState !== 'complete')
        throw new Error('The modeled Worker has no exact admitted materialization.');
      const target = await owner.readRuntimeTarget(anchor.runtimeTargetId);
      if (target.state !== 'ready' || !target.value)
        throw new Error('The modeled Worker has no admitted RuntimeTarget.');
      if (admission === 'owner') {
        const decision = await owner.firstSubmission({ attemptId, observedAt });
        if (decision.state !== 'admitted-now') return decision;
      } else {
        const entry = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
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
        retainPreparedTestNanoHostSubmission(coreDb, {
          admission: entry,
          attemptId,
          targetId: target.value.targetId,
          generation: String(target.value.connectionGeneration),
          observedAt,
          authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
        });
      }
      await seedTestNanoHostWorkerLaunch(
        coreDb,
        attemptId,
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
        attempt: attempts.requireSchedulerExecutionAttempt(coreDb, attemptId),
      };
    },
  });
}

/** Observes an accepted final before a closeout fault and replays its original owner via journal readers. */
export function observeAcceptedCloseoutFault(
  coreDb: CoreDb,
  store: FsStore,
  turnId: string,
  backend: FakeWorkerGovernanceBackend,
  executor: WorkerGovernanceTurnExecutor
) {
  const attemptId = testEntityId('attempt', `lease_${turnId}`);
  const readFinal = async () =>
    (await readAdmittedNanoHostNamed(coreDb, 'nanohost.core-final-readback', [attemptId, null]))
      .readback;
  const readAttempt = () => attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const terminalEvents = () =>
    store.getTurnEvents(turnId).filter((event) => event.event === 'turn.completed');
  const captureOriginal = async () => {
    const final = await readFinal();
    if (final?.state !== 'settled') throw new Error('Closeout fault has no accepted final.');
    expect(final.terminalData).toMatchObject({ status: 'completed', stopReason: 'completed' });
    const executionRef = final.grant.execution;
    const reader = createExecutionStepJournalReader(coreDb, executionRef.owner);
    const root = await reader.readExecution(executionRef);
    expect(root.exclusionRefs.length).toBeGreaterThan(0);
    return { final, attempt: readAttempt(), executionRef, exclusions: root.exclusionRefs };
  };
  let original: Awaited<ReturnType<typeof captureOriginal>> | undefined;
  const modeledBackend: WorkerGovernanceBackend = backend;
  const transcript = vi.mocked(modeledBackend.collectTranscript);
  const collect = transcript.getMockImplementation()!;
  transcript.mockImplementation(async (...args) => {
    original ??= await captureOriginal();
    return collect(...args);
  });
  const requireOriginal = () => {
    if (!original) throw new Error('Closeout did not read the original accepted evidence.');
    return original;
  };

  return {
    async expectHeld() {
      const { final, attempt, executionRef, exclusions } = requireOriginal();
      expect(await readFinal()).toEqual(final);
      expect(readAttempt()).toMatchObject({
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
      const reader = createExecutionStepJournalReader(coreDb, executionRef.owner);
      expect((await reader.readExecution(executionRef)).exclusionRefs).toEqual(exclusions);
      expect(terminalEvents()).toHaveLength(0);
      const completedReleases = (await reader.readEndedSteps(executionRef)).filter(
        (step) => step.ref.stepId === 'worker-terminal-release' && step.state === 'completed'
      );
      expect(completedReleases).toHaveLength(0);
    },
    async retryAndReplay() {
      const { final } = requireOriginal();
      const pkg = backend.lastPackage;
      if (!pkg) throw new Error('Closeout fault has no retained package.');
      const resume = async () => {
        const session = await readAdmittedBackendSession(coreDb, attemptId);
        if (!session) throw new Error('Closeout retry lost the original backend session.');
        return executor.resumeAcceptedFinalStatus(store, pkg, session, final);
      };
      expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      for (const _ of ['retry', 'replay']) {
        await expect(resume()).resolves.toBe('completed');
        expect(store.getTurnById(turnId)).toMatchObject({ status: 'completed' });
        expect(store.getTurnLineage(store.getTurnById(turnId))?.launchId).toBe(pkg.scope.launchId);
        expect(terminalEvents()).toEqual([
          expect.objectContaining({ data: expect.objectContaining({ stopReason: 'completed' }) }),
        ]);
        expect(backend.calls.filter((call) => call === 'cleanupSession')).toHaveLength(1);
      }
    },
  };
}

/** Starts one fixture Worker with a real admission and lease for its exact package lineage. */
export async function startWithExecutorAttempt(
  coreDb: CoreDb,
  executor: WorkerGovernanceTurnExecutor,
  store: FsStore,
  turn: ReturnType<FsStore['getTurnById']>,
  launchId: string,
  admittedAt: string,
  input: string,
  context: NonNullable<Parameters<WorkerGovernanceTurnExecutor['startTurn']>[3]>
): Promise<void> {
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  await recordExecutorAttempt(coreDb, {
    admittedAt,
    launchId,
    packageSnapshotId: `aepsnap_${turn.id}_${launchId}`,
    sandboxBindingRef,
    threadId: turn.threadId,
    turnId: turn.id,
    triggerActor: context.triggerActor ?? turn.triggerActor,
    workspaceId: workspaceIdForOwner(turn.owner),
    ...(context.requestId ? { requestId: context.requestId } : {}),
    turnInput: input,
  });
  return executor.startTurn(store, turn.id, input, {
    ...context,
    launchId,
    attemptId: testEntityId('attempt', `lease_${turn.id}`),
    sandboxBindingRef,
  });
}

/** Creates one worker turn with an explicit test-manifest agent assignment. */
export async function createAssignedTurn(
  store: FsStore,
  workspaceId: string,
  threadId: string,
  input: string,
  turnId?: string,
  commandReceipt?: IdempotentCommandReceipt,
  sourceRequestId?: string,
  queued = false
) {
  if (sourceRequestId) {
    if (commandReceipt) throw new Error('The original command owner creates its receipt.');
    const { turn } = await createNativeCommandTurn(
      store,
      { requestId: sourceRequestId, agentId: 'agent_codex_host' },
      workspaceId,
      threadId,
      input,
      { kind: 'user', id: LOCAL_USER_ID },
      null,
      { ...(turnId ? { turnId } : {}) }
    );
    return turn;
  }
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    input,
    {
      kind: 'user',
      id: LOCAL_USER_ID,
    },
    null,
    {
      ...(turnId ? { turnId } : {}),
      ...(queued
        ? {
            status: 'pending' as const,
            agentId: 'agent_codex_host',
            executorKind: 'worker' as const,
          }
        : {}),
      ...(commandReceipt
        ? {
            commandReceipt,
            triggerSource: { kind: 'user-input' as const, summary: 'Direct Worker input.' },
            ...(!turnId
              ? {
                  turnId: deriveEntityId('tu', [
                    JSON.stringify({ kind: 'user', id: LOCAL_USER_ID }),
                    workspaceId,
                    threadId,
                    commandReceipt.requestId,
                    null,
                  ]),
                }
              : {}),
          }
        : {}),
    }
  );
  if (queued) return turn;
  return await store.updateTurn(turn.id, {
    agentId: 'agent_codex_host',
  });
}

/** A Workspace run becomes a native resume source only after its conditional report. */
export async function recordEarlierWorkerRun(
  coreDb: CoreDb,
  store: FsStore,
  launchId: string,
  options: {
    digest?: string | null | false;
    createdAt?: string;
    threadId?: string;
    storage?: { storageRef: string; workSlotRef: string; attachmentGeneration?: number };
  } = {}
) {
  const workspaceId = DEFAULT_WORKER_WORKSPACE_ID;
  const threadId = options.threadId ?? DEFAULT_WORKER_THREAD_ID;
  const actor = { kind: 'user' as const, id: LOCAL_USER_ID };
  const turnInput = 'Earlier native conversation';
  const turn = await store.createTurn(workspaceId, threadId, turnInput, actor, null, {
    agentId: 'agent_codex_host',
    executorKind: 'worker',
    status: 'pending',
    ...(options.createdAt ? { startedAt: options.createdAt } : {}),
  });
  const environmentPackage = await resolveAgentEnvironmentPackage({
    coreDb,
    captureCoverage: { scope: 'server', value: 'off' },
    agentSetup: createTestAgentSetup(),
    launchId,
    backend: { kind: 'openshell' },
    createdAt: turn.startedAt!,
    triggerActor: actor,
    turn,
    turnInput,
    workspaceCwd: null,
    workspaceRoots: [],
  });
  const db = openTestWorkspaceDb(coreDb);
  try {
    await snapshotLedger.recordAgentEnvironmentPackageSnapshot(db, {
      environmentPackage,
      createdAt: turn.startedAt!,
    });
    const retainedStorage = {
      storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
      workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
      attachmentGeneration: 1,
      ...options.storage,
    };
    if (options.digest !== false) {
      const run = admitTestThreadRun(db, threadId, turn.id, launchId, {
        harnessKind: 'codex',
        attemptId: testEntityId('attempt', turn.id),
        environmentPackageSnapshotId: environmentPackage.snapshotId,
        retainedStorage,
      });
      if (options.digest) run.report(options.digest);
      run.finish();
    }
    return {
      workspaceId,
      threadId,
      turnId: turn.id,
      launchId,
      environmentPackage,
      retainedStorage,
    };
  } finally {
    closeTestCoreDb(db);
  }
}

/** Reads the current Thread resume proof through the admitted WorkspaceDb owner. */
export function reportedLaunch(coreDb: CoreDb, threadId: string) {
  const db = openTestWorkspaceDb(coreDb);
  try {
    return readThreadResumeProof(db, db.workspaceId, threadId);
  } finally {
    closeTestCoreDb(db);
  }
}

/** Returns a fake backend that also owns a private Harness interrupt channel. */
export function interruptibleBackend() {
  return Object.assign(new FakeWorkerGovernanceBackend(), {
    interruptTurn: vi.fn(async (_packageSnapshotId: string) => undefined),
  });
}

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
  const sessionWorkspace = openkit?.sessionWorkspace;
  if (!sessionWorkspace) {
    throw new Error('Materialized package is missing sessionWorkspace metadata.');
  }
  const binding = sessionWorkspace.materialization.inputs.find(
    (entry) => entry.inputId === inputId
  );
  const slot = sessionWorkspace.layout.slots.find((entry) => entry.id === binding?.slotId);
  if (!slot) {
    throw new Error(`Materialized package is missing a slot for workspace input ${inputId}.`);
  }
  return slot.path;
}

/** Clean modeled WorkerGovernanceBackend double for governance executor tests. */
export class FakeWorkerGovernanceBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public readonly calls: string[] = [];
  /** Candidate reply; private comparison evidence never includes echoed route plaintext. */
  public assistantText = 'Governed worker completed the task.';
  public artifactCollectionInvalid = false;
  public artifactRecoveryRequired = false;
  public failTeardown = false;
  public lastContext: Parameters<WorkerGovernanceBackend['materialize']>[1] | null = null;
  public lastPackage: AgentEnvironmentPackage | null = null;
  /** Private comparison evidence acquired only after admitted file delivery. */
  public readonly fileCredentialCheckValues: string[] = [];
  /** Optional canonical event transcript factory used by reconciliation tests. */
  public eventsJsonlFactory:
    | ((environmentPackage: AgentEnvironmentPackage) => string | Promise<string>)
    | null = null;
  public runtimeProvenanceFactory:
    | ((
        environmentPackage: AgentEnvironmentPackage
      ) => NonNullable<WorkerTranscriptPayload['runtimeProvenance']>)
    | null = null;
  private readonly capabilities: WorkerGovernanceBackendCapabilities['capabilities'];
  private readonly materializationStatus:
    | WorkerGovernanceMaterializationRecord['backendStatus']
    | undefined;
  private readonly sandboxName: string | undefined;

  public constructor(
    options: {
      capabilities?: WorkerGovernanceBackendCapabilities['capabilities'];
      materializationStatus?: WorkerGovernanceMaterializationRecord['backendStatus'];
      sandboxName?: string;
    } = {}
  ) {
    this.capabilities = options.capabilities ?? ['container', 'transcript-sink', 'worker-control'];
    this.materializationStatus = options.materializationStatus ?? {
      health: 'ready',
      version: '0.0.63',
    };
    this.sandboxName = options.sandboxName;
  }

  public async prepareLaunch(
    _materialization: Parameters<WorkerGovernanceBackend['prepareLaunch']>[0],
    _workspace: Parameters<WorkerGovernanceBackend['prepareLaunch']>[1],
    deliver?: Parameters<WorkerGovernanceBackend['prepareLaunch']>[2]
  ): Promise<void> {
    await deliver?.();
  }

  public async inspect(input: ExecutionBackendCorrelation) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'terminal' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public async cancel(input: ExecutionBackendCorrelation) {
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'unknown' as const,
      fenceRef: null,
      outcomeRef: null,
    };
  }

  public async release(input: Parameters<WorkerGovernanceBackend['release']>[0]) {
    expect(Object.values(input.proof)).toEqual([true, true, true, true, true, true]);
    const { proof: _proof, ...correlation } = input;
    return {
      ...correlation,
      state: 'released' as const,
      fenceRef: `fixture-fence:${input.attemptId}`,
    };
  }

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: this.capabilities,
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    };
  }

  public async validatePackage(): Promise<AgentEnvironmentValidationDiagnostic[]> {
    return [];
  }

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: this.sandboxName ?? testEntityId('sbxi', environmentPackage.scope.launchId),
      deploymentId: 'deployment_fake_executor',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
  }

  public async cleanupSession(): Promise<void> {
    this.calls.push('cleanupSession');
    if (this.failTeardown) {
      throw new Error('teardown failed');
    }
  }

  public async materialize(
    environmentPackage: AgentEnvironmentPackage,
    context?: Parameters<WorkerGovernanceBackend['materialize']>[1]
  ): Promise<WorkerGovernanceMaterializationRecord> {
    await context?.beforeMaterialization?.();
    this.calls.push('materialize');
    this.lastContext = context ?? null;
    this.lastPackage = environmentPackage;

    return {
      retainedStorage: {
        attachmentGeneration: 1,
        storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
        workSlotRef: workerStorageDefaultWorkSlotRef(
          environmentPackage.scope.workspaceId,
          environmentPackage.scope.threadId
        ),
      },
      backendKind: 'openshell',
      command: {
        argv: environmentPackage.runtime.command.argv,
        workingDirectory: environmentPackage.runtime.command.workingDirectory,
      },
      controlMode: environmentPackage.control.mode,
      packageId: environmentPackage.packageId,
      packageSnapshotId: environmentPackage.snapshotId,
      requiredCapabilities: environmentPackage.backend.requiredCapabilities,
      ...(this.materializationStatus ? { backendStatus: this.materializationStatus } : {}),
      sandbox: {
        name: this.sandboxName ?? testEntityId('sbxi', environmentPackage.scope.launchId),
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

  public async deliverCredentialBinding(
    packageSnapshotId: string,
    planId: string,
    receiptId: string,
    credentialValue: string,
    materialVersion: number,
    recheckAuthority: () => Promise<void>
  ) {
    await recheckAuthority();
    const supplied = this.lastContext?.runtimeFileCredentials?.find(
      (item) => item.planId === planId && item.receiptId === receiptId
    );
    expect(this.lastPackage?.snapshotId === packageSnapshotId).toBe(true);
    expect(supplied?.materialVersion === materialVersion).toBe(true);
    if (!supplied) throw new Error('Admitted private file supply missing.');
    this.fileCredentialCheckValues.push(credentialValue);
    return {
      declarationId: supplied.declarationId,
      planId,
      receiptId,
      materialVersion,
      access: 'read-only' as const,
      realizedProtection: {
        ephemeral: true as const,
        outsideRetainedStorage: true as const,
        excludedFromCapture: true as const,
        excludedFromExport: true as const,
      },
    };
  }

  public async submit(input: Parameters<WorkerGovernanceBackend['submit']>[0]) {
    this.calls.push('submit');
    return {
      ...input,
      disposition: 'accepted' as const,
      execution: 'pending' as const,
      fenceRef: null,
      outcomeRef: null,
      ...(input.credentialBindings
        ? {
            credentialReceipts: input.credentialBindings.map((binding) => ({
              declarationId: binding.declarationId,
              planId: binding.planId,
              receiptId: binding.receiptId,
              materialVersion: binding.material.version,
              access: binding.access,
              realizedProtection: binding.requiredProtection,
            })),
          }
        : {}),
    };
  }

  public async update(): Promise<AgentEnvironmentValidationDiagnostic[]> {
    return [];
  }

  public async collectEvidence(): Promise<WorkerGovernanceEvidenceRecord[]> {
    this.calls.push('collectEvidence');
    return [];
  }

  public async collectTranscript(): Promise<WorkerTranscriptPayload> {
    this.calls.push('collectTranscript');

    if (this.artifactCollectionInvalid) {
      throw Object.assign(new Error('Invalid Worker Artifact collection.'), {
        code: WORKER_ARTIFACT_COLLECTION_INVALID,
      });
    }
    if (this.artifactRecoveryRequired) {
      throw Object.assign(new Error('Restored Worker Artifact collection requires recovery.'), {
        code: WORKER_ARTIFACT_RECOVERY_REQUIRED,
      });
    }

    if (!this.lastPackage) {
      throw new Error('Package was not materialized.');
    }

    return {
      credentialCheckValues: {
        sensitiveValues: [
          ...(this.lastContext?.runtimeEnvCredentials ?? []).map((item) => item.credentialValue),
          ...this.fileCredentialCheckValues,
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
      ...(this.eventsJsonlFactory
        ? { eventsJsonl: await this.eventsJsonlFactory(this.lastPackage) }
        : {}),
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
          text: this.assistantText,
        },
      })}\n`,
      ...(this.runtimeProvenanceFactory
        ? { runtimeProvenance: this.runtimeProvenanceFactory(this.lastPackage) }
        : {}),
    };
  }

  public async collectWorkspaceChanges(): Promise<WorkerGovernanceWorkspaceChangeRecord[]> {
    this.calls.push('collectWorkspaceChanges');
    if (!this.lastPackage) {
      throw new Error('Package was not materialized.');
    }
    return [];
  }
}
