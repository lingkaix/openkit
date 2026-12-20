// Contract: docs/core/fault-tolerance.md and docs/core/sandbox.md: a Host's definite refusal of the Worker image
// fails the Turn before any Sandbox exists and releases the image object; an outcome the Host reports as unknown
// is not released as a refusal; a pre-enqueue refusal closes as not_accepted with one original release receipt only
// when the producer proves image.acquire was never enqueued, while an unknown outcome remains closing/unknown.
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AgentEnvironmentPackage,
  WorkerGovernanceBackendCapabilities,
} from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { cleanupNanoHostPreparation } from '../bootstrap/nanohost-recovery.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import { readRetainedNanoHostSubmission } from '../storage/nanohost-submitted-lease.js';
import {
  listBackendWorkspaceHandles,
  listWorkspaceMaterializationRecords,
} from '../storage/workspace-handoff-read.js';
import {
  currentAdmittedTestNanoHostOwner,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  testWorkerExecutorNanoHostJoins,
} from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import { createNativeCommandTurn } from '../test-support/native-task-admission.js';
import {
  createTestTaskThread,
  openTestTaskApp,
  prepareTestWorkerEnvironment,
  TEST_WORKER_IMAGE,
  turnReaching,
} from '../test-support/native-turn.js';
import { invoke } from '../test-support/operation-request.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestWorkspaceDb,
  disposeTestStore,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  acceptSchedulerExecutionObservation,
  listOpenSchedulerExecutionAttempts,
  recordSchedulerExecutionOperation,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from './execution-attempt-records.js';
import { createExecutionStepJournalReader } from './execution-journal.js';
import { createNanoHostInitialImageRequest } from './nanohost-effect-identity.js';
import type { WorkerGovernanceBackend } from './worker-governance-backend.js';
import {
  beginWorkerTurnJournalStep,
  endWorkerTurnJournalStep,
  WorkerGovernanceTurnExecutor,
} from './worker-governance-turn-executor.js';

const DEMO_WORKSPACE_ID = 'ws_00000000-0000-7000-8000-000000000001';
const DEMO_THREAD_ID = 'th_00000000-0000-7000-8000-000000000001';
const ATTEMPT_CLOCK = '2026-07-15T00:00:03.000Z';

async function startTaskAndAnswerImage(answer: (objectId: string) => HostObjectStatus) {
  const fixture = await openTestTaskApp();
  await prepareTestWorkerEnvironment(fixture, TEST_WORKER_IMAGE);
  const ids = await createTestTaskThread(fixture);
  const accepted = invoke(fixture.app, 'task.start', {
    ...ids,
    requestId: randomUUID(),
    input: 'Run one bounded Task.',
  });
  const image = await fixture.host.nextObject(
    'image run',
    (object) => object.kind === 'image' && object.want === 'run'
  );
  await fixture.host.exchange([answer(image.id)]);
  const started = await accepted;
  return { fixture, ids, image, turnId: started.turn.id };
}

async function settleFailedTurn(
  fixture: Awaited<ReturnType<typeof openTestTaskApp>>,
  ids: { workspaceId: string; threadId: string },
  turnId: string
) {
  const turn = await turnReaching(
    fixture,
    { ...ids, turnId },
    (read) => read.status === 'failed',
    fixture.host
  );
  await fixture.host.exchange();
  return turn;
}

class PreEnqueueImageRefusalBackend implements WorkerGovernanceBackend {
  public readonly id = 'nanohost';
  public readonly calls: string[] = [];
  public readonly release = vi.fn(async () => {
    throw new Error('Pre-enqueue image refusal must never release a submitted execution.');
  });
  public readonly cleanupSession = vi.fn(async () => {
    this.calls.push('cleanupSession');
  });

  public constructor(
    private readonly onMaterialize: NonNullable<WorkerGovernanceBackend['materialize']>
  ) {}

  public planSession(environmentPackage: AgentEnvironmentPackage) {
    return {
      launchId: environmentPackage.scope.launchId,
      backendKind: 'openshell' as const,
      backendSessionId: testEntityId('sbxi', environmentPackage.scope.launchId),
      deploymentId: 'deployment_image_refusal',
      packageSnapshotId: environmentPackage.snapshotId,
      runtimeTargetId: 'runtime-target-test',
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${environmentPackage.snapshotId}`,
      transientProviderInstanceId: null,
    };
  }

  public async describeCapabilities(): Promise<WorkerGovernanceBackendCapabilities> {
    return {
      capabilities: ['container', 'transcript-sink', 'worker-control'],
      dynamicCapabilities: [],
      kind: 'openshell',
      version: '0.0.63',
    };
  }

  public validatePackage() {
    return [];
  }

  public materialize: NonNullable<WorkerGovernanceBackend['materialize']> = async (
    pkg,
    context
  ) => {
    this.calls.push('materialize');
    return await this.onMaterialize(pkg, context);
  };

  public async submit(): Promise<never> {
    this.calls.push('submit');
    throw new Error('Pre-enqueue image refusal must never submit.');
  }

  public async inspect() {
    return null;
  }

  public async cancel(): Promise<never> {
    throw new Error('Pre-enqueue image refusal has no running execution to cancel.');
  }
}

describe('Worker image refusal', () => {
  it('fails the Turn and releases the image when the Host refuses it definitively', async () => {
    const { fixture, ids, image, turnId } = await startTaskAndAnswerImage((id) => ({
      id,
      kind: 'image',
      phase: 'failed',
      attempt: 1,
      cause: 'image_refused',
      residue: 'none',
    }));
    const turn = await settleFailedTurn(fixture, ids, turnId);
    expect(turn).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('image_refused') },
    });
    expect(fixture.host.received.some((object) => object.kind === 'sandbox')).toBe(false);
    expect(fixture.host.desired.find((object) => object.id === image.id)).toMatchObject({
      want: 'absent',
    });
  }, 90_000);

  it('fails the Turn naming the unknown outcome when the Host cannot say what became of the image', async () => {
    const { fixture, ids, turnId } = await startTaskAndAnswerImage((id) => ({
      id,
      kind: 'image',
      phase: 'unknown',
      attempt: 1,
      what: 'image_acquire_reply_lost',
      inspection: 'host_inspection_required',
    }));
    const turn = await settleFailedTurn(fixture, ids, turnId);
    expect(turn.error?.message).toContain('image_acquire_reply_lost');
    expect(fixture.host.received.some((object) => object.kind === 'sandbox')).toBe(false);
  }, 90_000);

  it.each([false, true])(
    'releases definite pre-enqueue image refusal only with its exact never-enqueued proof (unknown=%s)',
    async (unknown) => {
      const dataRoot = mkdtempSync(join(tmpdir(), `openkit-image-refusal-proof-${unknown}-`));
      const coreDb = createTestCoreDb(dataRoot);
      onTestFinished(() => disposeTestStore(dataRoot, coreDb));
      const userId = ensureLocalUser(coreDb);
      const store = await createDemoStore({ dataRoot });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: userId,
        workspaceId: DEMO_WORKSPACE_ID,
      });
      const requestId = '00000000-0000-4000-8000-000000000270';
      const { turn } = await createNativeCommandTurn(
        store,
        { requestId, agentId: 'agent_codex_host' },
        DEMO_WORKSPACE_ID,
        DEMO_THREAD_ID,
        'Prepare worker context',
        { kind: 'user', id: userId },
        null,
        { executorKind: 'worker', status: 'pending' }
      );
      const launchId = testEntityId('launch', `as_image_refusal_${unknown}`);
      const attemptId = testEntityId('attempt', `lease_${turn.id}`);
      const sandboxBindingRef = `lease-binding:image-refusal-${unknown}`;
      const packageSnapshotId = `aepsnap_${turn.id}_${launchId}`;
      const entry = await createTestQueueEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue:image-refusal:${turn.id}`,
        requestId,
        requestedAgentId: 'agent_codex_host',
        workspaceId: DEMO_WORKSPACE_ID,
        threadId: DEMO_THREAD_ID,
        turnId: turn.id,
        text: 'Prepare worker context',
        triggerActor: turn.triggerActor,
      });
      await withWorkerWorkspaceMembership(
        coreDb,
        { mode: 'workspace', workspaceId: DEMO_WORKSPACE_ID, listMembers: true },
        () =>
          recordTestExecutionAttempt(coreDb, {
            entry,
            attemptId,
            bindingRef: sandboxBindingRef,
            inputRef: packageSnapshotId,
            launchId,
            now: () => ATTEMPT_CLOCK,
          })
      );
      const agentSetup = createTestAgentSetup();
      const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
      await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
        deploymentId: 'deployment_image_refusal',
        identityId: 'identity_image_refusal',
        allocationAt: '2026-07-15T00:00:00.000Z',
        readyAt: '2026-07-15T00:00:01.000Z',
      });
      const refusal = new Error('NanoHost effect image.acquire already has a pending command.');
      const backend = new PreEnqueueImageRefusalBackend(async (pkg, context) => {
        await context?.beforeMaterialization?.();
        const anchor = await readAdmittedBackendSession(coreDb, attemptId);
        if (!anchor) throw new Error('The original image preparation has no Native anchor.');
        const { kind, requestId: imageRequestId } = createNanoHostInitialImageRequest(
          anchor,
          attemptId,
          pkg
        );
        const intent = recordSchedulerExecutionOperation(coreDb, {
          attemptId,
          operationId: imageRequestId,
          now: () => ATTEMPT_CLOCK,
        });
        const workspace = { dataRoot, workspaceId: anchor.workspaceId };
        const step = await beginWorkerTurnJournalStep(
          store,
          workspace,
          intent.turnId,
          'resolve-setup',
          {
            operation: kind,
            requestId: imageRequestId,
            bindingRef: intent.bindingRef,
            sequence: null,
          },
          {
            attemptId,
            operationId: imageRequestId,
            deadline: '2026-07-15T00:10:03.000Z',
            target: {
              backendKind: 'nanohost',
              targetId: anchor.runtimeTargetId,
              allocationRef: intent.bindingRef,
            },
            inputRefs: [intent.turnId, anchor.packageSnapshotId],
          }
        );
        await endWorkerTurnJournalStep(store, workspace, step, unknown ? 'unknown' : 'failed');
        acceptSchedulerExecutionObservation(coreDb, {
          ...schedulerExecutionCorrelation(intent),
          disposition: unknown ? 'unknown' : 'not_accepted',
          execution: 'unknown',
          fenceRef: null,
          outcomeRef: null,
        });
        throw refusal;
      });
      const executor = new WorkerGovernanceTurnExecutor({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        backend,
        coreDb,
        cleanupPreparation: (attempt, now, finish, readyBinding, unenqueued) => {
          const owner = currentAdmittedTestNanoHostOwner(coreDb);
          if (!owner) throw new Error('The original preparation owner is unavailable.');
          return cleanupNanoHostPreparation(
            coreDb,
            {
              readSnapshot: owner.readSnapshot,
              commitCleanupOnly: owner.commitCleanupOnly,
              writeStorageTransition: owner.workerStorageBinding,
            },
            attempt,
            () => 'sandbox.delete',
            async (_identity, carriage) => {
              const retained = await readAdmittedNanoHostNamed(coreDb, 'nanohost.cleanup-only', [
                attempt,
              ]);
              const deleteRequestId = retained?.proof?.occurrence?.deleteRequestId;
              if (!deleteRequestId)
                throw new Error('Preparation cleanup needs its admitted delete.');
              carriage.admit({ kind: 'sandbox.delete', requestId: deleteRequestId });
              await backend.cleanupSession();
              return { kind: 'deleted', requestId: deleteRequestId };
            },
            now,
            finish,
            readyBinding,
            unenqueued
          );
        },
        createLaunchId: () => launchId,
        now: () => ATTEMPT_CLOCK,
        ...testWorkerExecutorNanoHostJoins(nativeStorage),
      });
      const error = await executor
        .startTurn(store, turn.id, 'Prepare worker context', {
          attemptId,
          launchId,
          agentSetup,
          requestId,
          sandboxBindingRef,
          triggerActor: turn.triggerActor,
          workspaceRoots: [],
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(refusal.message);
      expect(store.getTurnById(turn.id)).toMatchObject({
        status: 'failed',
        error: { message: expect.stringContaining(refusal.message) },
      });
      expect(backend.calls).not.toContain('submit');
      expect(backend.release).not.toHaveBeenCalled();
      expect(backend.cleanupSession).not.toHaveBeenCalled();
      const attempt = requireSchedulerExecutionAttempt(coreDb, attemptId);
      expect(attempt).toMatchObject({
        phase: unknown ? 'closing' : 'closed',
        disposition: unknown ? 'unknown' : 'not_accepted',
        terminalCause: 'execution-failed',
        fenceRef: null,
        outcomeRef: null,
      });
      expect(readRetainedNanoHostSubmission(coreDb, attemptId)).toBeNull();
      expect(
        listOpenSchedulerExecutionAttempts(coreDb).some((owner) => owner.attemptId === attemptId)
      ).toBe(unknown);
      const journal = createExecutionStepJournalReader(coreDb, { kind: 'server' });
      const ended = await journal.readEndedSteps({
        owner: { kind: 'server' },
        executionId: `scheduler-lifecycle:${attemptId}`,
      });
      expect(
        ended.filter((step) => step.state === 'completed' && step.control?.kind === 'release')
      ).toHaveLength(unknown ? 0 : 1);
      expect(
        await requireNanoHostSnapshot(coreDb, 'nanohost.core-workspace-image-release', [
          DEMO_WORKSPACE_ID,
          attempt,
        ])
      ).toBe(!unknown);
      expect(
        await requireNanoHostSnapshot(coreDb, 'nanohost.core-workspace-unknown-image', [
          DEMO_WORKSPACE_ID,
          attempt,
        ])
      ).toBe(unknown);
      const workspaceDb = createTestWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
      try {
        expect(listBackendWorkspaceHandles(workspaceDb, DEMO_WORKSPACE_ID)).toEqual([]);
        expect(listWorkspaceMaterializationRecords(workspaceDb, DEMO_WORKSPACE_ID)).toEqual([]);
      } finally {
        closeTestCoreDb(workspaceDb);
      }
    }
  );
});
