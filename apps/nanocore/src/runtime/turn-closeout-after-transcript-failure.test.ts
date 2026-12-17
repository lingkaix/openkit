import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { responsibleUserIdForActor } from '@openkit/protocol';
import { WorkerCanonicalEventRecordSchema } from '@openkit/worker-protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { commandRequestExpiresAt, commandRequestKey, type FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import type { CoreSchedulerQueueEntry } from '../scheduler-records.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from '../storage/nanohost-worker-binding.js';
import { readWorkspaceQueueInput } from '../storage/workspace-queue-inputs.js';
import {
  currentAdmittedTestNanoHostOwner,
  openAdmittedTestNanoHost,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostCompletedWorkspaceHandoff,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireSchedulerExecutionAttempt } from './execution-attempt-records.js';
import {
  acceptSchedulerExecutionObservation,
  schedulerExecutionCorrelation,
} from './execution-attempts.js';
import { commandInputHash, type IdempotentCommandReceipt } from './idempotent-command.js';
import type { NanoHostRuntimeTargetRecord } from './nanohost-runtime-target-records.js';
import {
  getSchedulerPreparationClaims,
  runSchedulerDispatchLoop,
} from './scheduler-dispatch-loop.js';
import type { TurnStartRuntimeContext } from './types.js';
import { recordWorkerBackendSessionMaterializing } from './worker-backend-sessions.js';
import { getWorkerControlAcceptedFinalStatus } from './worker-control-records.js';

const UNKNOWN_CLOSEOUT_FAULT = 'Closeout cleanup lookup failed.';

function prepareTestReceipt(entry: CoreSchedulerQueueEntry): IdempotentCommandReceipt {
  const scope = {
    actorId: responsibleUserIdForActor(entry.triggerActor)!,
    workspaceId: entry.workspaceId,
    threadId: entry.threadId,
  };
  const createdAt = new Date().toISOString();
  return {
    key: commandRequestKey('turn.start', entry.requestId, scope),
    command: 'turn.start',
    requestId: entry.requestId,
    inputHash: commandInputHash({ queueEntryId: entry.queueEntryId }),
    scope,
    responseKind: 'turn',
    createdAt,
    expiresAt: commandRequestExpiresAt(createdAt),
  };
}

async function publishTestAdmission(store: FsStore, entry: CoreSchedulerQueueEntry) {
  const dataRoot = store.getDataRoot();
  const staged = dataRoot && readWorkspaceQueueInput(dataRoot, entry, entry.inputRef);
  if (!staged) throw new Error('Fixture input is unavailable.');
  await store.createTurn(
    entry.workspaceId,
    entry.threadId,
    staged.text,
    entry.triggerActor,
    undefined,
    {
      turnId: entry.turnId,
      status: 'pending',
      agentId: entry.requestedAgentId,
      executorKind: 'worker',
      commandReceipt: prepareTestReceipt(entry),
    }
  );
}

async function seedSubmittedWorker(
  coreDb: CoreDb,
  target: NanoHostRuntimeTargetRecord,
  attemptId: string,
  observedAt: string
) {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  const admission = requireSchedulerAdmissionEntry(coreDb, attempt.queueEntryId);
  const registration = {
    launchId: attempt.launchId!,
    packageSnapshotId: attempt.inputRef!,
    workerControlTokenHash: 'a'.repeat(64),
    workerInferenceTokenHash: 'b'.repeat(64),
    workerCapabilityTokenHash: 'c'.repeat(64),
  };
  await recordWorkerBackendSessionMaterializing(coreDb, {
    backendLineage: { imageRef: 'openkit/worker-codex:dev', kind: 'reference' },
    backendVersion: 'test',
    identity: {
      launchId: registration.launchId,
      packageSnapshotId: registration.packageSnapshotId,
      backendKind: 'openshell',
      backendSessionId: testEntityId('sbxi', `closeout-${attempt.turnId}`),
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${registration.packageSnapshotId}`,
      transientProviderInstanceId: null,
    },
    lineage: {
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      turnId: attempt.turnId,
    },
    sandboxBindingRef: attempt.bindingRef!,
    now: () => observedAt,
  });
  const { value } = await openAdmittedTestNanoHost(coreDb);
  await value.owner.backendSession({
    kind: 'transition',
    attemptId,
    fromState: 'materializing',
    toState: 'materialized',
    observedAt,
  });
  await seedTestNanoHostCompletedWorkspaceHandoff(coreDb, attemptId);
  retainPreparedTestNanoHostSubmission(coreDb, {
    admission,
    attemptId,
    targetId: target.targetId,
    generation: String(target.connectionGeneration),
    observedAt,
    authorityRefs: [
      admission.queueEntryId,
      commandInputHash({
        runtimeTargetId: target.targetId,
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        physicalEpoch: target.physicalEpoch,
        connectionGeneration: target.connectionGeneration,
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        launchId: registration.launchId,
      }),
    ],
  });
  await seedTestNanoHostWorkerLaunch(coreDb, attemptId, registration, observedAt);
  return { ...registration, queueEntryId: admission.queueEntryId };
}

async function acceptCompletedFinal(
  coreDb: CoreDb,
  attemptId: string,
  registration: Awaited<ReturnType<typeof seedSubmittedWorker>>,
  acceptedAt: string
) {
  const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
  const original = readRetainedNanoHostSubmission(coreDb, attemptId);
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!original || !owner) throw new Error('Closeout witness lost its original Worker lease.');
  await owner.workerControlFinalStatus({
    lineage: nanoHostWorkerLineage(original),
    sandboxBindingRef: attempt.bindingRef!,
    tokenHash: registration.workerControlTokenHash,
    payload: {
      terminalData: {
        status: 'completed',
        stopReason: 'completed',
        evidenceManifestDigests: {},
      },
      sequence: 1,
      acceptedAt,
      eventAcceptedAt: acceptedAt,
    },
  });
}

class CloseoutFaultExecutor extends SimulatedTurnExecutor {
  public invocation: Promise<unknown> | undefined;

  public constructor(
    private readonly fixtureCore: CoreDb,
    private readonly target: NanoHostRuntimeTargetRecord,
    private readonly finalIntake: boolean
  ) {
    super({ coreDb: fixtureCore });
  }

  private async acknowledgeSubmission(attemptId: string) {
    const attempt = requireSchedulerExecutionAttempt(this.fixtureCore, attemptId);
    if (!attempt.deadline) throw new Error('Closeout witness lost its submission clock.');
    const observation = await this.submit({
      ...schedulerExecutionCorrelation(attempt),
      deadline: attempt.deadline,
    });
    await acceptSchedulerExecutionObservation(this.fixtureCore, observation);
  }

  public override async startTurn(
    _store: FsStore,
    _turnId: string,
    _input: string,
    context?: TurnStartRuntimeContext
  ): Promise<void> {
    if (!context?.attemptId) throw new Error('Closeout witness needs its real Core attempt.');
    const observedAt = '2026-07-05T00:00:03.000Z';
    const registration = await seedSubmittedWorker(
      this.fixtureCore,
      this.target,
      context.attemptId,
      observedAt
    );
    await this.acknowledgeSubmission(context.attemptId);
    this.invocation = getSchedulerPreparationClaims(this.fixtureCore).get(
      registration.queueEntryId
    );
    await context.onSubmissionSettled?.();
    if (this.finalIntake) {
      await acceptCompletedFinal(this.fixtureCore, context.attemptId, registration, observedAt);
    }
    throw new Error(UNKNOWN_CLOSEOUT_FAULT);
  }
}

function localProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    {
      baseUrl: 'http://127.0.0.1:11434/v1',
      defaultModel: 'openai/gpt-5.2',
      displayName: 'Closeout fixture provider',
      id: 'agent-openrouter',
      kind: 'local',
      models: ['openai/gpt-5.2'],
      modelMetadata: { 'openai/gpt-5.2': { temperature: false } },
    },
  ]);
}

async function closeoutFixture(finalIntake: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'openkit-turn-closeout-transcript-'));
  const coreDb = createTestCoreDb(root);
  ensureLocalUser(coreDb);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  const store = await createDemoStore({ dataRoot: root });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const agentSetup = createTestAgentSetup();
  await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  const target = await recordTestNativeRuntimeTarget(coreDb);
  const turnExecutor = new CloseoutFaultExecutor(coreDb, target, finalIntake);
  const turnId = testEntityId('tu', finalIntake ? 'closeout-final-intake' : 'closeout-control');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: turnExecutor.executionBackend.id,
    queueEntryId: randomUUID(),
    requestId: randomUUID(),
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: DEMO_THREAD_ID,
    turnId,
    requestedAgentId: agentSetup.manifest.id,
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    text: 'Close out after transcript reconciliation fails',
    profileRef: 'default',
    modelId: 'openai/gpt-5.2',
  });
  await publishTestAdmission(store, entry);
  return { coreDb, entry, store, turnExecutor, agentSetup, turnId };
}

async function nativeTranscriptCloseoutFixture() {
  const root = mkdtempSync(join(tmpdir(), 'openkit-turn-closeout-native-transcript-'));
  const coreDb = createTestCoreDb(root);
  ensureLocalUser(coreDb);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    closeTestCoreDb(coreDb);
    rmSync(root, { recursive: true, force: true });
  });
  const store = await createDemoStore({ dataRoot: root });
  recordWorkspaceOwnerMembership({
    coreDb,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
    workspaceId: DEMO_WORKSPACE_ID,
  });
  const agentSetup = createTestAgentSetup({
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
  await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  const configuration = createInMemoryRuntimeConfigSnapshot({
    ...loadRuntimeConfig(root),
    dataRoot: root,
    agentManifests: [agentSetup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: localProviderRegistry(),
  });
  const native = await createNativeTaskAdmissionFixture(coreDb, store, {
    readRuntimeConfig: () => configuration,
  });
  const turnId = testEntityId('tu', 'closeout-owner-transcript');
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: randomUUID(),
    requestId: randomUUID(),
    workspaceId: DEMO_WORKSPACE_ID,
    threadId: DEMO_THREAD_ID,
    turnId,
    requestedAgentId: agentSetup.manifest.id,
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    text: 'Close out after the transcript owner rejects the transcript',
    profileRef: 'default',
    modelId: 'openai/gpt-5.2',
  });
  await publishTestAdmission(store, entry);
  return {
    attemptId: testEntityId('attempt', 'closeout-owner-transcript'),
    coreDb,
    entry,
    launchId: testEntityId('launch', 'closeout-owner-transcript'),
    native,
    store,
    turnId,
  };
}

async function runCloseoutDispatch(fixture: Awaited<ReturnType<typeof closeoutFixture>>) {
  return runSchedulerDispatchLoop({
    coreDb: fixture.coreDb,
    store: fixture.store,
    turnExecutor: fixture.turnExecutor,
    executionBackend: fixture.turnExecutor.executionBackend,
    agentManifests: [fixture.agentSetup.manifest],
    gatewayConfig: createTestGatewayConfig(),
    providerRegistry: localProviderRegistry(),
    maxDispatches: 1,
    now: () => '2026-07-05T00:00:02.000Z',
  });
}

async function settleCloseoutDispatch(fixture: Awaited<ReturnType<typeof closeoutFixture>>) {
  const dispatched = await runCloseoutDispatch(fixture);
  expect(dispatched.startedTurns).toHaveLength(1);
  const invocation = fixture.turnExecutor.invocation;
  if (!invocation) throw new Error('Scheduler closeout invocation was not retained.');
  await expect(invocation).rejects.toBeInstanceOf(Error);
}

it('fails terminally when the transcript owner rejects the transcript after final-status intake', async () => {
  const fixture = await nativeTranscriptCloseoutFixture();
  const diagnostics = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let admitted: Awaited<ReturnType<typeof fixture.native.admitTurn>> | undefined;
  try {
    admitted = await fixture.native.admitTurn(fixture.entry, {
      attemptId: fixture.attemptId,
      launchId: fixture.launchId,
      candidateLaunchId: fixture.launchId,
    });
    const transcript = fixture.native.outside.transcripts.get(fixture.turnId);
    if (!transcript) throw new Error('Native transcript witness lost its accepted start lineage.');
    transcript.events.push(
      WorkerCanonicalEventRecordSchema.parse({
        schemaVersion: 1,
        kind: 'event',
        sequence: 1,
        lineage: transcript.lineage,
        event: { type: 'worker.heartbeat', data: { status: 'running' } },
      })
    );
    await admitted.complete().catch(() => undefined);
    const ownerDiagnosticCodes =
      diagnostics.mock.calls
        .flat()
        .join(' ')
        .match(/diagnosticCodes=([^;]+)/)?.[1]
        ?.split(',') ?? [];
    expect(ownerDiagnosticCodes).toContain('worker_transcript_live_event_missing');
    expect(
      readTestEvidence(fixture.coreDb, (sqlite) =>
        getWorkerControlAcceptedFinalStatus({ sqlite }, transcript.lineage)
      )
    ).toMatchObject({ status: 'completed', stopReason: 'completed' });
    expect(fixture.store.getTurnById(fixture.turnId).status).toBe('failed');
    expect(fixture.store.getTurnById(fixture.turnId).error).toMatchObject({
      code: 'worker_transcript_validation_failed',
    });
    const completed = fixture.store
      .getTurnEvents(fixture.turnId)
      .filter((event) => event.event === 'turn.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.data).toMatchObject({
      type: 'turn-completed',
      turn: { error: { code: 'worker_transcript_validation_failed' } },
    });
  } finally {
    diagnostics.mockRestore();
    await admitted?.cleanup();
    await fixture.native.restore();
  }
});

it('keeps an unknown closeout error after final-status intake held without a terminal event', async () => {
  const fixture = await closeoutFixture(true);
  await settleCloseoutDispatch(fixture);
  expect(fixture.store.getTurnById(fixture.turnId).status).toBe('running');
  expect(
    fixture.store.getTurnEvents(fixture.turnId).filter((event) => event.event === 'turn.completed')
  ).toHaveLength(0);
});

it('terminalizes an unknown closeout error before final-status intake', async () => {
  const fixture = await closeoutFixture(false);
  await settleCloseoutDispatch(fixture);
  expect(fixture.store.getTurnById(fixture.turnId).status).toBe('failed');
  expect(
    fixture.store.getTurnEvents(fixture.turnId).filter((event) => event.event === 'turn.completed')
  ).toHaveLength(1);
});
