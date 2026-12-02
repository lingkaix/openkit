// openkit-test-platform: posix
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId, isEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import type { CoreDb } from '../storage/db.js';
import { ControlHarnessLifecycleInputSchema } from '../storage/harness-lifecycle-codecs.js';
import {
  cloneWorkerStartRuntimeTargetFault,
  closeWorkerStartBindingOwner,
  countWorkerStartBindings,
  countWorkerStartStorageParticipants,
  countWorkerStartUnreleasedPlacements,
  createWorkerStartBindingOwner,
  deleteWorkerStartBindingFault,
  dispatchWorkerStartHarnessOperation,
  hasWorkerStartAgentSessionBinding,
  openWorkerStartBindingOwnerReader,
  openWorkerStartWorkspaceReader,
  readWorkerStartAgentSessionProduct,
  readWorkerStartHarnessActiveTurnCount,
  readWorkerStartHarnessOpenSessionCount,
  readWorkerStartHarnessOperationState,
  readWorkerStartNativeHandle,
  releaseWorkerStartQueuePublicationHold,
  reopenWorkerStartBindingOwner,
  transactWorkerStartBindingStorage,
  type WorkerStartBindingOwner,
  withWorkerStartAgentSessionEnvironmentFault,
  withWorkerStartAgentSessionStorageFault,
  withWorkerStartAgentSessionThreadFault,
  writeWorkerStartBindingPlacementFault,
  writeWorkerStartBindingSandboxFault,
  writeWorkerStartBindingWorkSlotFault,
  writeWorkerStartNativeHandleDigestFault,
  writeWorkerStartNegativeReleaseProofFault,
  writeWorkerStartProjectionLossFault,
  writeWorkerStartQueuePublicationHoldFault,
  writeWorkerStartReleasedPlacementHistoryFault,
} from '../storage/test-support/worker-start-binding-witness.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { retainPreparedTestNanoHostSubmission } from '../test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import {
  closeTestCoreDb,
  createTestCoreDb,
  createTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { recordCoreHarnessConsumption } from './core-journal-records.js';
import {
  acceptSchedulerExecutionObservation,
  closeSchedulerExecutionAttemptWithFence,
  markSchedulerExecutionAttemptClosing,
} from './execution-attempt-records.js';
import {
  acknowledgeNanoHostHarnessResult,
  createNanoHostHarnessRuntime,
  dispatchNanoHostHarnessOperation,
  inspectNanoHostIdleCloseConsumption,
  openNanoHostAgentSessionBinding,
  prepareNanoHostHarnessOperation,
  queueNanoHostHarnessOperation,
  readNanoHostWorkerStartBinding,
  settleNanoHostHarnessOperation,
} from './nanohost-harness-records.js';
import {
  allocateNanoHostRuntimeTargetConnectionGeneration,
  upsertNanoHostRuntimeTarget,
} from './nanohost-runtime-target-records.js';
import {
  markWorkerBackendWorkspaceHandoffComplete,
  recordWorkerBackendSessionMaterializing,
  transitionWorkerBackendSessionState,
} from './worker-backend-session-records.js';
import {
  activateWorkerStorageAttachment,
  admitWorkerStorageContributor,
  authorizeAttachedWorkerStorageReplacement,
  getWorkerStorageParticipant,
  getWorkerStoragePlacement,
  prepareWorkerStorageContributor,
  reserveWorkerStoragePlacement,
  workerStorageProviderAddress,
} from './worker-storage-binding-records.js';

const now = '2026-11-30T00:00:00.000Z';

/** Reserves a real fixture claim through A4, without claiming provider readiness or physical delivery. */
function reserveFixturePlacement(
  owner: WorkerStartBindingOwner,
  {
    workspaceId,
    threadId,
    agentSessionId,
  }: { workspaceId: string; threadId: string; agentSessionId: string },
  suffix = ''
) {
  const target = {
    targetId: `target${suffix}`,
    identityId: 'identity',
    deploymentId: 'deployment',
  };
  const epoch = testEntityId('hepoch', 'worker-start');
  if (suffix) {
    // Only the rollback-scoped fault needs a second target projection. Each target keeps one slot.
    cloneWorkerStartRuntimeTargetFault(owner, 'target', target.targetId);
  } else {
    allocateNanoHostRuntimeTargetConnectionGeneration(owner, { ...target, observedAt: now });
    upsertNanoHostRuntimeTarget(owner, {
      ...target,
      connectionGeneration: 1,
      physicalEpoch: epoch,
      predecessorFenced: true,
      freshEmpty: true,
      ready: true,
      observedAt: now,
    });
  }
  const attemptId = allocateEntityId('attempt');
  const storageRef = allocateEntityId('wst');
  const responsibleUserId = allocateEntityId('usr');
  const layout = {
    family: 'worker',
    version: '1',
    uid: 1000,
    gid: 1000,
    workingDirectory: '/workspace',
    platform: { architecture: 'amd64', os: 'linux' },
    targets: [{ target: '/workspace' }],
  };
  const contributor = prepareWorkerStorageContributor(
    { storageRef, workspaceId, contributors: [] },
    {
      layout,
      workspaceId,
      threadId,
      responsibleUserId,
      purpose: 'work',
      authorizeContributor: () => true,
    },
    now,
    1
  );
  const projection = {
    sandboxBindingRef: `sandbox-binding${suffix}`,
    sandboxIntegrationBindingRef: `integration-binding${suffix}`,
    sandboxCompatibilityKey: `sha256:${'b'.repeat(64)}`,
    imageDigest: `sha256:${'c'.repeat(64)}`,
    environmentClass: 'worker',
    maxOpenSessions: 2,
    maxHarnesses: 2,
    maxActiveTurns: 1,
  };
  const { binding: storage } = transactWorkerStartBindingStorage(owner, () =>
    reserveWorkerStoragePlacement(owner, {
      kind: 'create-and-reserve',
      storageRef,
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      agentSessionId,
      workspaceId,
      threadId,
      expectedRevision: 1,
      responsibleUserId,
      purpose: 'work',
      authorizedContributorRefs: [contributor.contributorRef],
      now,
      layout,
      placement: {
        target: { ...target, connectionGeneration: 1, originHostEpochId: epoch },
        createAttemptId: attemptId,
        createOperationId: `original-create${suffix}`,
        createPayloadDigest: `sha256:${'a'.repeat(64)}`,
        createPrincipalRef: 'principal',
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerGatewayRef: 'original-gateway',
        providerWorkspace: 'original-workspace',
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection,
      },
    })
  );
  const placement = getWorkerStoragePlacement(owner, { createAttemptId: attemptId })!;
  return { storage, placement, projection, workSlotRef: contributor.workSlotRef };
}

/** Activates the exact reserved attachment through the storage writer, using its committed Create result. */
function activateFixturePlacement(
  owner: WorkerStartBindingOwner,
  reserved: ReturnType<typeof reserveFixturePlacement>
) {
  const { storage, placement, projection } = reserved;
  const targets = storage.targets
    .filter(({ active }) => active)
    .map((target) => ({ ...target, initialized: true }));
  return activateWorkerStorageAttachment(owner, {
    storageRef: storage.storageRef,
    expectedRevision: storage.revision,
    attachmentGeneration: placement.writerGeneration,
    sandboxBindingRef: projection.sandboxBindingRef,
    targets,
    createSuccess: {
      original: placement,
      connectionGeneration: 1,
      result: {
        sandboxId: placement.providerAddress,
        state: placement.providerAddress,
        providerNativeId: `native:${placement.sandboxRuntimeId}`,
        storage: {
          storageRef: storage.storageRef,
          attachmentGeneration: storage.attachmentGeneration,
          layoutDigest: storage.layoutDigest,
          scopeDigest: storage.scopeDigest,
          targets: targets.map(({ target, volumeRef, initialized }) => ({
            target,
            volumeRef,
            initialized,
          })),
        },
      },
    },
    now,
  });
}

/** Builds one serving fixture through the real reservation, activation, Harness creation, and binding writers. */
function fixture(
  arg?: 'original' | 'successor' | { core: CoreDb; workspaceId: string; threadId: string }
) {
  const opening = typeof arg === 'string' ? arg : 'original';
  const scope = typeof arg === 'object' ? arg : undefined;
  const core =
    scope?.core ?? createTestCoreDb(mkdtempSync(join(tmpdir(), 'openkit-worker-start-binding-')));
  const root = core.dataRoot;
  const path = join(root, 'extension.sqlite');
  const owner = createWorkerStartBindingOwner(path);
  onTestFinished(() => {
    closeWorkerStartBindingOwner(owner);
    if (!scope) {
      closeTestCoreDb(core);
      rmSync(root, { force: true, recursive: true });
    }
  });
  const agentSessionId = allocateEntityId('as');
  const workspaceId = scope?.workspaceId ?? allocateEntityId('ws');
  const threadId = scope?.threadId ?? allocateEntityId('th');
  const reserved = reserveFixturePlacement(owner, {
    workspaceId,
    threadId,
    agentSessionId,
  });
  const { placement, projection, workSlotRef } = reserved;
  const storage = activateFixturePlacement(owner, reserved);
  const activatedPlacement = getWorkerStoragePlacement(owner, {
    createAttemptId: placement.createAttemptId,
  })!;
  createNanoHostHarnessRuntime(owner, {
    maxActiveTurns: 1,
    adapterId: 'pi',
    adapterVersion: '1',
    harnessBindingRef: 'harness-binding',
    harnessInstanceId: 'harness',
    harnessCompatibilityKey: 'd'.repeat(64),
    imageDigest: projection.imageDigest,
    originPhysicalEpoch: activatedPlacement.originHostEpochId,
    runtimeTargetId: activatedPlacement.runtimeTargetId,
    sandboxBindingRef: projection.sandboxBindingRef,
    sandboxCompatibilityKey: projection.sandboxCompatibilityKey,
    sandboxIntegrationBindingRef: projection.sandboxIntegrationBindingRef,
    sandboxRuntimeId: activatedPlacement.sandboxRuntimeId,
    timestamp: now,
  });
  const openingSessionId = opening === 'original' ? agentSessionId : allocateEntityId('as');
  openNanoHostAgentSessionBinding(owner, {
    harnessInstanceId: 'harness',
    agentSessionRuntimeBindingId: 'binding',
    agentSessionId: openingSessionId,
    workspaceId,
    threadId,
    agentSessionCompatibilityKey: 'e'.repeat(64),
    effectiveSetupGeneration: 1,
    timestamp: now,
  });
  const body = {
    agentSessionRuntimeBindingId: 'binding',
    agentSessionId: openingSessionId,
    agentSessionCompatibilityKey: 'e'.repeat(64),
    effectiveSetupGeneration: 1,
    adapterId: 'pi',
    resume: null,
    workspaceId,
    threadId,
  };
  const input = {
    harnessInstanceId: 'harness',
    operation: 'session.open' as const,
    body,
    workSlotRef,
    timestamp: now,
  };
  const prepared = prepareNanoHostHarnessOperation(core, input, owner);
  return {
    core,
    owner,
    path,
    input: { ...input, prepared },
    storage,
    placement: activatedPlacement,
    projection,
  };
}

/** Admits a sibling slot without changing the Volume's first holder. */
function admitSecondSlot({ owner, input, storage }: ReturnType<typeof fixture>, threadId: string) {
  const attached = storage;
  const agentSessionId = allocateEntityId('as');
  const shared = admitWorkerStorageContributor(owner, {
    storageRef: storage.storageRef,
    workspaceId: storage.workspaceId,
    expectedRevision: attached.revision,
    layout: attached.layout,
    responsibleUserId: attached.contributors[0]!.responsibleUserId,
    purpose: 'work',
    threadId,
    agentSessionId,
    admissionAttemptId: allocateEntityId('attempt'),
    authorizeContributor: () => true,
    now,
  });
  const selected = shared.contributors.find((contributor) => contributor.threadId === threadId)!;
  openNanoHostAgentSessionBinding(owner, {
    harnessInstanceId: input.harnessInstanceId,
    agentSessionRuntimeBindingId: 'second-binding',
    agentSessionId,
    workspaceId: storage.workspaceId,
    threadId,
    agentSessionCompatibilityKey: input.body.agentSessionCompatibilityKey,
    effectiveSetupGeneration: 1,
    timestamp: now,
  });
  const second = {
    harnessInstanceId: input.harnessInstanceId,
    operation: input.operation,
    timestamp: input.timestamp,
    workSlotRef: selected.workSlotRef,
    body: {
      ...input.body,
      agentSessionRuntimeBindingId: 'second-binding',
      agentSessionId,
      threadId,
    },
  };
  return { second, selected, shared };
}

describe('original Worker start bindings', () => {
  it('refuses a successor at the pre-effect selector but admits the same held session again', () => {
    const { owner, input, storage, placement } = fixture();
    const attached = storage;
    const selection = {
      storageRef: storage.storageRef,
      workspaceId: storage.workspaceId,
      expectedRevision: attached.revision,
      sandboxBindingRef: 'sandbox-binding',
      threadId: input.body.threadId,
      reuseWorkSlotRef: input.prepared.workSlotRef,
      responsibleUserId: attached.contributors[0]!.responsibleUserId,
      purpose: 'work' as const,
      authorizeContributor: () => true,
    };
    // Simulate only transfer to the next caller; no Native effect is issued by this record test.
    let continuations = 0;
    const select = (agentSessionId: string) => {
      const binding = authorizeAttachedWorkerStorageReplacement(owner, {
        ...selection,
        agentSessionId,
      });
      continuations++;
      return binding;
    };
    expect(() => select(allocateEntityId('as'))).toThrow(
      expect.objectContaining({ code: 'occupied' })
    );
    expect(() => select('')).toThrow(expect.objectContaining({ code: 'authorization_denied' }));
    expect(continuations).toBe(0);
    expect(select(input.body.agentSessionId)).toEqual(attached);
    expect(continuations).toBe(1);
    expect(countWorkerStartStorageParticipants(owner)).toBe(1);
    // A negative retained flag is not a real stop or permission to release the writer.
    writeWorkerStartNegativeReleaseProofFault(owner, placement.createAttemptId);
    expect(() => select(input.body.agentSessionId)).toThrow(
      expect.objectContaining({ code: 'storage_fenced' })
    );
    expect(continuations).toBe(1);
  });

  it.each(['missing', 'retired'] as const)(
    'does not queue session.open from contributor history with a %s participant',
    (condition) => {
      const { core, owner, path, input, placement } = fixture(
        condition === 'missing' ? 'successor' : 'original'
      );
      if (condition === 'retired') {
        // Negative control only: the retained flag cannot grant a Writer release.
        writeWorkerStartNegativeReleaseProofFault(owner, placement.createAttemptId);
      }
      const original = getWorkerStorageParticipant(owner, {
        admissionAttemptId: placement.createAttemptId,
      })!;
      expect(original).toMatchObject({
        threadId: input.body.threadId,
        workSlotRef: input.prepared.workSlotRef,
        releaseProofRef: condition === 'missing' ? null : 'negative-control-only',
      });
      expect(input.body.agentSessionId === original.agentSessionId).toBe(condition === 'retired');
      const observer = openWorkerStartBindingOwnerReader(path);
      try {
        expect(() => queueNanoHostHarnessOperation(core, input, owner)).toThrow(
          /admitted work slot/
        );
        expect(
          readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
        ).toBeNull();
        expect(readWorkerStartHarnessOperationState(observer, input.harnessInstanceId)).toEqual({
          operation_state: 'idle',
          next_sequence: 0,
        });
        expect(countWorkerStartBindings(observer)).toBe(0);
        expect(
          getWorkerStorageParticipant(observer, { admissionAttemptId: placement.createAttemptId })
        ).toEqual(original);
      } finally {
        closeWorkerStartBindingOwner(observer);
      }
    }
  );

  const observations = [
    ['ready', null],
    ['unknown with handoff', null],
    ['unknown without handoff', null],
    ['pending after ready', null],
    ['absent after ready', null],
    ['different digest after ready', null],
    ['resume with pending result', null],
    ['resume with different digest', null],
    ['genuine deferred handle', 'pending'],
    ['deferred close after unknown', 'unknown'],
    ['deferred close after absent', 'absent'],
    ['absent inspection after unknown', 'unknown'],
    ['ready inspection after absent', 'absent'],
    ['unknown inspection after absent', 'absent'],
    ['ready turn.start after absent', 'absent'],
    ['non-idle close', null],
  ] as const;

  it.each(observations)('uses exact resume evidence after %s', async (observation, state) => {
    const deferredState = state;
    const root = mkdtempSync(join(tmpdir(), 'openkit-worker-close-handoff-'));
    const core = createTestCoreDb(root);
    onTestFinished(async () => {
      await shutdownTestStoreWorker();
      closeTestCoreDb(core);
      rmSync(root, { force: true, recursive: true });
    });
    const userId = ensureLocalUser(core);
    const store = createTestStore({ dataRoot: root });
    const workspace = await store.createWorkspace('Original close owner');
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId: workspace.id,
      ownerUserId: userId,
    });
    const firstThread = await store.createThread(workspace.id, 'First holder Thread');
    const first = fixture({ core, workspaceId: workspace.id, threadId: firstThread.id });
    const { owner, placement } = first;
    const useSecondSlot = observation === 'unknown with handoff';
    const thread = useSecondSlot
      ? await store.createThread(workspace.id, 'Original close Thread')
      : firstThread;
    const initial = useSecondSlot ? admitSecondSlot(first, thread.id).second : first.input;
    const nativeHandleDigest = '8'.repeat(64);
    const differentDigest = '9'.repeat(64);
    const resume =
      observation === 'resume with pending result' ||
      observation === 'resume with different digest';
    const deferred = deferredState !== null;
    const nonIdle = observation === 'non-idle close';
    const input = resume
      ? {
          ...initial,
          body: {
            ...initial.body,
            resume: { locator: allocateEntityId('as'), digest: nativeHandleDigest },
          },
        }
      : initial;
    const initialCapacity = useSecondSlot ? 2 : 1;
    const retainedStorage = {
      storageRef: placement.storageRef,
      workSlotRef: input.workSlotRef,
      attachmentGeneration: placement.writerGeneration,
    };
    const session = await store.createAgentSession({
      id: input.body.agentSessionId,
      agentId: 'fixture-agent',
      workspaceId: workspace.id,
      threadId: thread.id,
      status: 'idle',
      message: null,
      createdAt: now,
      updatedAt: now,
      environmentPackageSnapshotId: 'original-package',
      retainedStorage,
    });
    const sandboxIntegrationBindingRef = 'integration-binding';
    const dispatch = async () => {
      const command = await dispatchWorkerStartHarnessOperation({
        dataRoot: root,
        ownerPath: first.path,
        sandboxIntegrationBindingRef,
        observedAt: now,
      });
      if (!command) throw new Error('Expected one queued Harness command.');
      return command;
    };
    const settle = (result: Parameters<typeof settleNanoHostHarnessOperation>[1]['result']) =>
      transactWorkerStartBindingStorage(owner, () =>
        settleNanoHostHarnessOperation(
          core,
          { sandboxIntegrationBindingRef, result, timestamp: now },
          owner
        )
      );
    queueNanoHostHarnessOperation(
      core,
      { ...input, prepared: prepareNanoHostHarnessOperation(core, input, owner) },
      owner
    );
    const open = await dispatch();
    const readHandle = () => readWorkerStartNativeHandle(owner, session.id);
    const opened = {
      schemaVersion: open.schemaVersion,
      operationId: open.operationId,
      sequence: open.sequence,
      harnessInstanceId: open.harnessInstanceId,
      disposition: 'succeeded' as const,
      body: {
        state: 'open',
        nativeHandleState: deferred ? 'pending' : 'ready',
        nativeHandleDigest: deferred ? null : nativeHandleDigest,
        maxActiveTurns: 1,
      },
    };
    if (resume) {
      const pending = observation === 'resume with pending result';
      expect(() =>
        settle({
          ...opened,
          body: {
            ...opened.body,
            nativeHandleState: pending ? 'pending' : 'ready',
            nativeHandleDigest: pending ? null : differentDigest,
          },
        })
      ).toThrow(/original resume digest/);
      expect(readHandle()).toEqual({ state: 'pending', digest: null });
      expect(settle(opened)).toBe('settled');
      expect(readHandle()).toEqual({ state: 'ready', digest: nativeHandleDigest });
      return;
    }
    expect(settle(opened)).toBe('settled');
    const acknowledge = (result: Parameters<typeof settle>[0], turnId = allocateEntityId('tu')) =>
      transactWorkerStartBindingStorage(core, () =>
        acknowledgeNanoHostHarnessResult(
          core,
          {
            harnessBindingRef: 'harness-binding',
            result,
            timestamp: now,
            consumerReceipt: JSON.stringify({
              workspaceId: workspace.id,
              turnId,
              executionId: result.operationId,
              stepId: 'handoff-consumer',
            }),
          },
          owner
        )
      );
    const startTurn = async () => {
      const turnId = allocateEntityId('tu');
      const leaseId = allocateEntityId('attempt');
      const entry = createSchedulerAdmissionEntry(core, {
        backendId: 'nanohost',
        now: () => now,
        queueEntryId: `turn-start-${turnId}`,
        requestId: `turn-start-request-${turnId}`,
        requestedAgentId: session.agentId,
        threadId: thread.id,
        triggerActor: { id: userId, kind: 'user' },
        turnId,
        inputRef: schedulerFixtureInput(workspace.id, turnId, 'Start the first Turn'),
        workspaceId: workspace.id,
      });
      const attempt = recordTestExecutionAttempt(core, {
        entry,
        attemptId: leaseId,
        agentSessionId: session.id,
        inputRef: 'original-package',
        bindingRef: 'sandbox-binding',
        now: () => now,
      });
      recordWorkerBackendSessionMaterializing(
        core,
        {
          identity: {
            agentSessionId: session.id,
            backendKind: 'openshell',
            backendSessionId: `fixture-harness-${leaseId}`,
            deploymentId: 'deployment',
            packageSnapshotId: 'original-package',
            runtimeTargetId: placement.runtimeTargetId,
            stagingDirectoryRef: 'server/runtime/worker-backend-sessions/original-package',
            transientProviderInstanceId: null,
          },
          backendVersion: 'test',
          backendLineage: { kind: 'reference', imageRef: first.projection.imageDigest },
          lineage: { workspaceId: workspace.id, threadId: thread.id, turnId },
          sandboxBindingRef: 'sandbox-binding',
          now: () => now,
        },
        { owner, attempt }
      );
      transitionWorkerBackendSessionState(owner, {
        attemptId: leaseId,
        fromState: 'materializing',
        toState: 'materialized',
        now: () => now,
      });
      markWorkerBackendWorkspaceHandoffComplete(owner, {
        attemptId: leaseId,
        now: () => now,
      });
      const submission = retainPreparedTestNanoHostSubmission(core, {
        admission: entry,
        attemptId: leaseId,
        targetId: placement.runtimeTargetId,
        generation: '1',
        observedAt: now,
      });
      const request = {
        harnessInstanceId: open.harnessInstanceId,
        operation: 'turn.start' as const,
        timestamp: now,
        body: {
          aepRef: 'sandbox://aep/1',
          contextPackageId: 'context-package-1',
          contextRef: 'sandbox://context/1',
          deadline: submission.grant.deadline!,
          agentSessionId: session.id,
          agentSessionRuntimeBindingId: input.body.agentSessionRuntimeBindingId,
          leaseId,
          packageSnapshotId: 'original-package',
          threadId: thread.id,
          turnId,
          turnSequence: 0,
          workspaceId: workspace.id,
        },
      };
      const prepared = prepareNanoHostHarnessOperation(core, request, owner);
      queueNanoHostHarnessOperation(core, { ...request, prepared }, owner);
      return { ...(await dispatch()), leaseId, turnId, grant: submission.grant };
    };
    const closeCompletedTurnAttempt = (started: {
      readonly leaseId: string;
      readonly turnId: string;
      readonly grant: {
        readonly backendId: string;
        readonly bindingRef: string | null;
        readonly inputRef: string | null;
        readonly operationId: string | null;
      };
    }) => {
      const correlation = {
        attemptId: started.leaseId,
        backendId: started.grant.backendId,
        bindingRef: started.grant.bindingRef,
        inputRef: started.grant.inputRef,
        operationId: started.grant.operationId,
      };
      const outcomeRef = `outcome:${started.turnId}`;
      if (
        acceptSchedulerExecutionObservation(core, {
          ...correlation,
          disposition: 'accepted',
          execution: 'terminal',
          outcomeRef,
          fenceRef: null,
        }) === null
      )
        throw new Error('Expected the exact submitted Turn terminal observation.');
      markSchedulerExecutionAttemptClosing(core, {
        attemptId: started.leaseId,
        cause: 'turn-completed',
        outcomeRef,
        now: () => now,
      });
      closeSchedulerExecutionAttemptWithFence(core, {
        correlation,
        fenceRef: `fence:${started.leaseId}`,
        proof: {
          terminalHandoff: true,
          output: true,
          evidence: true,
          outsideWorkspaceCollection: true,
          integrationDrain: true,
          routesRevoked: true,
        },
        now: () => now,
      });
    };
    acknowledge(opened);
    const original = readNanoHostWorkerStartBinding(core, open.operationId, owner)!;
    const queueSelector = async (operation: 'session.inspect' | 'session.close') => {
      const request = {
        ...input,
        operation,
        body: {
          agentSessionId: session.id,
          agentSessionRuntimeBindingId: input.body.agentSessionRuntimeBindingId,
        },
      };
      queueNanoHostHarnessOperation(
        core,
        { ...request, prepared: prepareNanoHostHarnessOperation(core, request, owner) },
        owner
      );
      return dispatch();
    };
    if (observation === 'unknown with handoff')
      await store.updateAgentSession(session.id, { nativeHandleDigest });
    const observedState =
      deferredState ??
      (observation === 'pending after ready'
        ? 'pending'
        : observation === 'absent after ready'
          ? 'absent'
          : observation === 'different digest after ready'
            ? 'ready'
            : 'unknown');
    if (
      observation === 'different digest after ready' ||
      nonIdle ||
      observation === 'deferred close after unknown'
    ) {
      const started = await startTurn();
      const startedResult = {
        schemaVersion: started.schemaVersion,
        operationId: started.operationId,
        sequence: started.sequence,
        harnessInstanceId: started.harnessInstanceId,
        disposition: 'succeeded' as const,
        body: {
          state: 'started',
          nativeHandleState: deferred ? 'pending' : 'ready',
          nativeHandleDigest: deferred ? null : nativeHandleDigest,
        },
      };
      expect(settle(startedResult)).toBe('settled');
      acknowledge(startedResult, started.turnId);
      if (observation === 'deferred close after unknown') closeCompletedTurnAttempt(started);
    }
    // Use actual inspection queue, dispatch and result settlement, including the terminal UPDATE arm.
    const inspect = async (
      state: 'pending' | 'ready' | 'unknown' | 'absent',
      lifecycle = 'failed'
    ) => {
      const { schemaVersion, operationId, sequence, harnessInstanceId } =
        await queueSelector('session.inspect');
      return {
        schemaVersion,
        operationId,
        sequence,
        harnessInstanceId,
        disposition: 'succeeded' as const,
        body: {
          state: lifecycle,
          childState: 'absent',
          cleanupState: 'clean',
          nativeHandleState: state,
          nativeHandleDigest: state === 'ready' ? differentDigest : null,
        },
      };
    };
    if (observation !== 'ready' && !nonIdle) {
      const inspected = await inspect(
        observedState,
        observation === 'ready turn.start after absent' ? 'open' : 'failed'
      );
      if (!deferred && observedState !== 'unknown') {
        expect(() => settle(inspected)).toThrow(/native handle transition/);
        expect(readHandle()).toEqual({ state: 'ready', digest: nativeHandleDigest });
        if (observedState === 'ready') {
          expect(readWorkerStartHarnessActiveTurnCount(owner, input.harnessInstanceId)).toBe(1);
          expect(settle({ ...inspected, body: { ...inspected.body, nativeHandleDigest } })).toBe(
            'settled'
          );
          expect(readWorkerStartHarnessActiveTurnCount(owner, input.harnessInstanceId)).toBe(0);
        }
        return;
      }
      expect(settle(inspected)).toBe('settled');
      acknowledge(inspected);
    }
    if (
      observation === 'absent inspection after unknown' ||
      observation === 'ready inspection after absent'
    ) {
      const invalid = await inspect(
        observation === 'absent inspection after unknown' ? 'absent' : 'ready'
      );
      expect(() => settle(invalid)).toThrow(/native handle transition/);
      expect(readHandle()).toEqual({ state: deferredState, digest: null });
      // A corrected receipt for the same operation can complete and leave close available.
      const corrected = {
        ...invalid,
        body: { ...invalid.body, nativeHandleState: deferredState, nativeHandleDigest: null },
      };
      expect(settle(corrected)).toBe('settled');
      acknowledge(corrected);
    }
    if (observation === 'unknown inspection after absent') {
      const unknown = await inspect('unknown');
      expect(settle(unknown)).toBe('settled');
      expect(settle(unknown)).toBe('replayed');
      acknowledge(unknown);
      expect(readHandle()).toEqual({ state: 'absent', digest: null });
    }
    if (observation === 'ready turn.start after absent') {
      const { schemaVersion, operationId, sequence, harnessInstanceId } = await startTurn();
      expect(() =>
        settle({
          schemaVersion,
          operationId,
          sequence,
          harnessInstanceId,
          disposition: 'succeeded',
          body: { state: 'started', nativeHandleState: 'ready', nativeHandleDigest },
        })
      ).toThrow(/native handle transition/);
      expect(readHandle()).toEqual({ state: 'absent', digest: null });
      expect(readWorkerStartHarnessActiveTurnCount(owner, input.harnessInstanceId)).toBe(0);
      return;
    }
    const close = await queueSelector('session.close');
    const result = {
      schemaVersion: close.schemaVersion,
      operationId: close.operationId,
      sequence: close.sequence,
      harnessInstanceId: close.harnessInstanceId,
      disposition: 'succeeded' as const,
      body: { state: 'closed', childState: 'absent', privateState: 'absent' },
    };
    const observeClose = () =>
      inspectNanoHostIdleCloseConsumption(
        core,
        { sandboxIntegrationBindingRef, result, timestamp: now },
        owner
      );
    const capacity = () => readWorkerStartHarnessOpenSessionCount(owner, input.harnessInstanceId);
    // The close receipt remains actionable after Native reopens, including after an unknown inspection.
    reopenWorkerStartBindingOwner(owner);
    if (deferred) {
      expect(readHandle()).toEqual({ state: deferredState, digest: null });
      const durableSession = await store.getAgentSession(session.id);
      expect(durableSession?.id).toBe(session.id);
      expect(durableSession?.nativeHandleDigest ?? null).toBeNull();
      expect(capacity()).toBe(initialCapacity);
      const consumer = observeClose()!;
      transactWorkerStartBindingStorage(core, () =>
        recordCoreHarnessConsumption(core, consumer.key, consumer.consumer, now)
      );
      expect(settle(result)).toBe('settled');
      expect(readHandle()).toBeUndefined();
      expect(capacity()).toBe(0);
      expect(settle(result)).toBe('replayed');
      expect(capacity()).toBe(0);
      return;
    }
    if (nonIdle) {
      const active = () => readWorkerStartHarnessActiveTurnCount(owner, input.harnessInstanceId);
      expect(observeClose()).toBeNull();
      expect(() => settle(result)).toThrow(/resume handoff/);
      expect(capacity()).toBe(initialCapacity);
      expect(active()).toBe(1);
      await store.updateAgentSession(session.id, { nativeHandleDigest });
      expect(settle(result)).toBe('settled');
      expect(settle(result)).toBe('replayed');
      expect(capacity()).toBe(0);
      expect(active()).toBe(0);
      return;
    }
    if (observation !== 'ready')
      expect(readHandle()).toEqual({ state: 'unknown', digest: nativeHandleDigest });
    if (observation !== 'unknown with handoff') {
      expect(() => observeClose()).toThrow(/resume handoff/);
      expect(capacity()).toBe(initialCapacity);
      expect(readNanoHostWorkerStartBinding(core, open.operationId, owner)).toEqual(original);
      if (observation === 'unknown without handoff') {
        expect(() => settle(result)).toThrow(/resume handoff/);
        expect(capacity()).toBe(initialCapacity);
        return;
      }
      await store.updateAgentSession(session.id, { nativeHandleDigest });
    }
    const consumer = observeClose()!;
    transactWorkerStartBindingStorage(core, () =>
      recordCoreHarnessConsumption(core, consumer.key, consumer.consumer, now)
    );
    // Faults after the exact Core ACK must not let it substitute for the handoff at Native deletion.
    const refuseClose = () => {
      expect(() => settle(result)).toThrow(/resume handoff/);
      expect(capacity()).toBe(initialCapacity);
    };
    const rollback = new Error('Restore fixture evidence');
    const withNativeFault = <T>(fault: () => T, verify: (value: T) => void = refuseClose) => {
      try {
        transactWorkerStartBindingStorage(owner, () => {
          verify(fault());
          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      }
    };
    for (const fault of [
      () => {
        writeWorkerStartNativeHandleDigestFault(owner, session.id, differentDigest);
        expect(readHandle()).toEqual({
          state: useSecondSlot ? 'unknown' : 'ready',
          digest: differentDigest,
        });
      },
      () => deleteWorkerStartBindingFault(owner, open.operationId),
      ...(useSecondSlot
        ? [
            () => {
              // Both slots are valid contributors of this generation; only the original agrees with the AgentSession.
              writeWorkerStartBindingWorkSlotFault(
                owner,
                open.operationId,
                first.input.workSlotRef
              );
              expect(
                readNanoHostWorkerStartBinding(core, open.operationId, owner)?.workSlotRef
              ).toBe(first.input.workSlotRef);
            },
          ]
        : []),
    ])
      withNativeFault(fault);

    if (useSecondSlot) {
      const reader = openWorkerStartWorkspaceReader(root, workspace.id);
      try {
        const verifyWorkspaceFault = (change: Record<string, unknown>, verify = refuseClose) => {
          // The ordinary independent reader can still use the faulted record, so the close predicate decides.
          expect(
            readWorkerStartAgentSessionProduct(reader, workspace.id, session.id)?.record
          ).toMatchObject(change);
          verify();
        };
        withWorkerStartAgentSessionThreadFault(reader, session.id, firstThread.id, () =>
          verifyWorkspaceFault({ threadId: firstThread.id })
        );
        withWorkerStartAgentSessionEnvironmentFault(reader, session.id, () =>
          verifyWorkspaceFault({ environmentPackageSnapshotId: null })
        );
        const wrongStorageRef = { ...retainedStorage, storageRef: allocateEntityId('wst') };
        withWorkerStartAgentSessionStorageFault(reader, session.id, wrongStorageRef, () =>
          verifyWorkspaceFault({ retainedStorage: wrongStorageRef })
        );
        const wrongGeneration = {
          ...retainedStorage,
          attachmentGeneration: retainedStorage.attachmentGeneration + 1,
        };
        withWorkerStartAgentSessionStorageFault(reader, session.id, wrongGeneration, () =>
          verifyWorkspaceFault({ retainedStorage: wrongGeneration })
        );

        withNativeFault(
          () => {
            // Reserve the foreign placement on a separate fixture target without changing either slot limit.
            const foreign = reserveFixturePlacement(
              owner,
              { workspaceId: workspace.id, threadId: thread.id, agentSessionId: session.id },
              '-other'
            );
            const foreignStorage = {
              storageRef: foreign.placement.storageRef,
              workSlotRef: foreign.workSlotRef,
              attachmentGeneration: foreign.placement.writerGeneration,
            };
            writeWorkerStartBindingPlacementFault(owner, {
              startOperationId: open.operationId,
              sandboxRuntimeId: foreign.placement.sandboxRuntimeId,
              workSlotRef: foreignStorage.workSlotRef,
            });
            expect(readNanoHostWorkerStartBinding(core, open.operationId, owner)).toMatchObject({
              sandboxRuntimeId: foreign.placement.sandboxRuntimeId,
              placement: foreign.placement,
            });
            return foreignStorage;
            // Align the storage predicates with the other valid claim, not the resident Harness's Sandbox.
          },
          (foreignStorage) =>
            withWorkerStartAgentSessionStorageFault(reader, session.id, foreignStorage, () =>
              verifyWorkspaceFault({ retainedStorage: foreignStorage })
            )
        );

        withNativeFault(() => {
          // A released same-target incarnation is readable history, never the resident Harness Sandbox.
          const historicalRuntimeId = allocateEntityId('sbxi');
          writeWorkerStartReleasedPlacementHistoryFault(owner, {
            sourceSandboxRuntimeId: placement.sandboxRuntimeId,
            historicalRuntimeId,
            providerAddress: workerStorageProviderAddress(historicalRuntimeId),
            createAttemptId: allocateEntityId('attempt'),
          });
          writeWorkerStartBindingSandboxFault(owner, open.operationId, historicalRuntimeId);
          const start = readNanoHostWorkerStartBinding(core, open.operationId, owner);
          expect(start?.sandboxRuntimeId).toBe(historicalRuntimeId);
          expect(start?.sandboxRuntimeId).not.toBe(placement.sandboxRuntimeId);
          expect(start?.placement).toMatchObject({
            runtimeTargetId: placement.runtimeTargetId,
            originHostEpochId: placement.originHostEpochId,
            storageRef: placement.storageRef,
            writerGeneration: placement.writerGeneration,
            releaseProofRef: 'historical-release-proof',
          });
          expect(countWorkerStartUnreleasedPlacements(owner, placement.storageRef)).toBe(1);
        });
      } finally {
        closeTestCoreDb(reader);
      }
    }
    expect(settle(result)).toBe('settled');
    expect(capacity()).toBe(initialCapacity - 1);
    if (useSecondSlot) {
      expect(input.workSlotRef).not.toBe(first.input.workSlotRef);
      expect(
        getWorkerStorageParticipant(owner, { admissionAttemptId: placement.createAttemptId })
      ).toMatchObject({
        storageRef: placement.storageRef,
        attachmentGeneration: placement.writerGeneration,
        releaseProofRef: null,
        agentSessionId: first.input.body.agentSessionId,
        workSlotRef: first.input.workSlotRef,
      });
      expect(hasWorkerStartAgentSessionBinding(owner, first.input.body.agentSessionId)).toBe(true);
    }
    expect(hasWorkerStartAgentSessionBinding(owner, session.id)).toBe(false);

    reopenWorkerStartBindingOwner(owner);
    const reopened = openWorkerStartWorkspaceReader(root, workspace.id);
    try {
      const retained = readWorkerStartAgentSessionProduct(reopened, workspace.id, session.id);
      expect(retained?.record).toMatchObject({
        id: session.id,
        nativeHandleDigest,
        retainedStorage,
        environmentPackageSnapshotId: 'original-package',
      });
      expect(readNanoHostWorkerStartBinding(core, open.operationId, owner)).toEqual(original);
      expect(
        getWorkerStoragePlacement(owner, { sandboxRuntimeId: placement.sandboxRuntimeId })
      ).toEqual(placement);
      expect(settle(result)).toBe('replayed');
      expect(capacity()).toBe(initialCapacity - 1);
    } finally {
      closeTestCoreDb(reopened);
    }
  });

  it('binds the selected second admitted slot on one placement, not the Volume current holder', () => {
    const first = fixture();
    const { core, owner, input, placement } = first;
    const { second, selected } = admitSecondSlot(first, allocateEntityId('th'));
    const { agentSessionId } = second.body;
    const original = getWorkerStorageParticipant(owner, {
      admissionAttemptId: placement.createAttemptId,
    });
    expect(original).toMatchObject({
      storageRef: placement.storageRef,
      attachmentGeneration: placement.writerGeneration,
      releaseProofRef: null,
      agentSessionId: input.body.agentSessionId,
      workSlotRef: input.prepared.workSlotRef,
    });
    expect(selected.workSlotRef).not.toBe(original?.workSlotRef);
    expect(original?.agentSessionId).toBe(input.body.agentSessionId);
    expect(original?.workSlotRef).toBe(input.workSlotRef);
    expect(selected.attachmentGeneration).toBe(placement.writerGeneration);
    const prepared = prepareNanoHostHarnessOperation(core, second, owner);
    const originalOrder = prepared.command.operationId;
    const queued = {
      harnessInstanceId: second.harnessInstanceId,
      operation: second.operation,
      body: second.body,
      timestamp: second.timestamp,
      prepared,
    };
    // The exact start selection must survive the private Native queue codec, without changing its command body.
    expect(
      ControlHarnessLifecycleInputSchema.parse({ ...queued, kind: 'operation.queue' })
    ).toMatchObject({
      prepared: { workSlotRef: selected.workSlotRef },
    });
    expect(() =>
      queueNanoHostHarnessOperation(
        core,
        {
          ...queued,
          prepared: { ...prepared, workSlotRef: original!.workSlotRef },
        },
        owner
      )
    ).toThrow(/admitted work slot/);
    expect(readNanoHostWorkerStartBinding(core, originalOrder, owner)).toBeNull();
    expect(queueNanoHostHarnessOperation(core, queued, owner)).toBe(0);
    expect(readNanoHostWorkerStartBinding(core, originalOrder, owner)).toMatchObject({
      agentSessionId,
      workSlotRef: selected.workSlotRef,
      sandboxRuntimeId: placement.sandboxRuntimeId,
      placement,
    });
    expect(
      getWorkerStorageParticipant(owner, { admissionAttemptId: placement.createAttemptId })
    ).toEqual(original);
    expect(() =>
      queueNanoHostHarnessOperation(
        core,
        {
          ...queued,
          prepared: { ...prepared, workSlotRef: original!.workSlotRef },
        },
        owner
      )
    ).toThrow(/original Worker start binding conflicts/);
  });

  it('refuses a new open after the original open was refused without losing the original Worker', () => {
    const { core, owner, input } = fixture();
    const sandboxIntegrationBindingRef = 'integration-binding';
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    const { schemaVersion, operationId, sequence, harnessInstanceId } =
      dispatchNanoHostHarnessOperation(
        core,
        { sandboxIntegrationBindingRef, now: () => now },
        { owner }
      )!;
    const result = {
      schemaVersion,
      operationId,
      sequence,
      harnessInstanceId,
      disposition: 'refused' as const,
      body: { reasonCode: 'dependency_failed' },
    };
    expect(
      transactWorkerStartBindingStorage(owner, () =>
        settleNanoHostHarnessOperation(
          core,
          { sandboxIntegrationBindingRef, result, timestamp: now },
          owner
        )
      )
    ).toBe('settled');
    transactWorkerStartBindingStorage(core, () =>
      acknowledgeNanoHostHarnessResult(
        core,
        {
          harnessBindingRef: 'harness-binding',
          result,
          timestamp: now,
          consumerReceipt: JSON.stringify({
            workspaceId: input.body.workspaceId,
            turnId: allocateEntityId('tu'),
            executionId: operationId,
            stepId: 'open-consumer',
          }),
        },
        owner
      )
    );
    const original = readNanoHostWorkerStartBinding(core, operationId, owner);
    expect(original?.workerId).toSatisfy((id: string) => isEntityId('wkr', id));
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    const prepared = prepareNanoHostHarnessOperation(core, input, owner);
    expect(prepared.command.sequence).toBe(1);
    expect(prepared.command.operationId).not.toBe(operationId);
    expect(() => queueNanoHostHarnessOperation(core, { ...input, prepared }, owner)).toThrow(
      /already has an original Worker start/
    );
    expect(readNanoHostWorkerStartBinding(core, prepared.command.operationId, owner)).toBeNull();
    expect(readNanoHostWorkerStartBinding(core, operationId, owner)).toEqual(original);
  });

  it('publishes no start or Worker before commit and rolls both back on queue failure', () => {
    const { core, owner, path, input } = fixture();
    const observer = openWorkerStartBindingOwnerReader(path);
    try {
      expect(() =>
        transactWorkerStartBindingStorage(owner, () => {
          queueNanoHostHarnessOperation(core, input, owner);
          expect(
            readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
          ).toBeNull();
          expect(
            readWorkerStartHarnessOperationState(observer, input.harnessInstanceId)?.operation_state
          ).toBe('idle');
          throw new Error('lost transaction before commit');
        })
      ).toThrow('lost transaction before commit');
      expect(
        readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
      ).toBeNull();
      expect(
        readWorkerStartHarnessOperationState(observer, input.harnessInstanceId)?.operation_state
      ).toBe('idle');
      // Inject a failure after the binding INSERT, at publication; neither half may survive.
      writeWorkerStartQueuePublicationHoldFault(owner);
      expect(() => queueNanoHostHarnessOperation(core, input, owner)).toThrow(
        'held queue publication'
      );
      expect(
        readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)
      ).toBeNull();
      releaseWorkerStartQueuePublicationHold(owner);
      expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
      expect(
        readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, observer)?.workerId
      ).toSatisfy((id: string) => isEntityId('wkr', id));
      expect(
        readWorkerStartHarnessOperationState(observer, input.harnessInstanceId)?.operation_state
      ).toBe('queued');
    } finally {
      closeWorkerStartBindingOwner(observer);
    }
  });

  it('reads one original Worker after reply loss, reopen and loss of current projections without republishing', () => {
    const { core, owner, input, placement } = fixture();
    queueNanoHostHarnessOperation(core, input, owner);
    const original = readNanoHostWorkerStartBinding(
      core,
      input.prepared.command.operationId,
      owner
    )!;
    expect(original).toMatchObject({
      startOperationId: input.prepared.command.operationId,
      agentSessionId: input.body.agentSessionId,
      sandboxRuntimeId: placement.sandboxRuntimeId,
      workSlotRef: input.prepared.workSlotRef,
      placement,
    });
    expect(isEntityId('wkr', original.workerId)).toBe(true);
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    expect(readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, owner)).toEqual(
      original
    );
    reopenWorkerStartBindingOwner(owner);
    expect(readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, owner)).toEqual(
      original
    );
    // Deliberate projection loss is not a real subsequent-command or stop witness; those need the paired pin.
    writeWorkerStartProjectionLossFault(owner);
    expect(readNanoHostWorkerStartBinding(core, input.prepared.command.operationId, owner)).toEqual(
      original
    );
    expect(queueNanoHostHarnessOperation(core, input, owner)).toBe(0);
    expect(
      readWorkerStartHarnessOperationState(owner, input.harnessInstanceId)?.operation_state
    ).toBe('idle');
    expect(countWorkerStartBindings(owner)).toBe(1);
    expect(readNanoHostWorkerStartBinding(core, 'f'.repeat(64), owner)).toBeNull();
    const changed = { ...input, body: { ...input.body, effectiveSetupGeneration: 2 } };
    expect(() => queueNanoHostHarnessOperation(core, changed, owner)).toThrow(/original command/);
    const independent = fixture();
    queueNanoHostHarnessOperation(independent.core, independent.input, independent.owner);
    expect(
      readNanoHostWorkerStartBinding(
        independent.core,
        independent.input.prepared.command.operationId,
        independent.owner
      )?.workerId
    ).not.toBe(original.workerId);
  });
});
