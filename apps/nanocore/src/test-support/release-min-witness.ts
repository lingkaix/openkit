import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { readCorePlacementRetirement } from '../runtime/core-journal-records.js';
import type { SchedulerExecutionAttemptRecord } from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  decodeExecutionJournalInvocation,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { nanoHostSandboxCompatibilityKey } from '../runtime/nanohost-compatibility.js';
import {
  createNanoHostEffectRequest,
  nanoHostCleanupEffectInput,
  nanoHostSandboxIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import {
  claimNanoHostIdleSandboxDrain,
  markNanoHostHarnessOperationUnknown,
  restoreNanoHostSandboxAdmissionIfSafe,
} from '../runtime/nanohost-harness.js';
import { inspectNanoHostAgentSessionContinuity } from '../runtime/nanohost-harness-records.js';
import { readOriginalNanoHostPlacementForAttempt } from '../runtime/nanohost-original-placement.js';
import { getWorkerBackendSession } from '../runtime/worker-backend-session-records.js';
import type { WorkerStorageBinding } from '../runtime/worker-storage-binding-records.js';
import { requireCorePlacementWriterAbsence } from '../storage/core-journal-native.js';
import type { CoreDb } from '../storage/db.js';
import { openCoreReadDb, openWorkspaceDb } from '../storage/db.js';
import { createNanoHostCoreReads } from '../storage/nanohost-core-reads.js';
import { currentAdmittedTestNanoHostOwner, readAdmittedTestNanoHost } from './admitted-nanohost.js';
import { queueTestPreparedHarnessOperation } from './execution-attempt.js';
import type { recordTestNativeRuntimeTarget } from './native-environment.js';
import { readAdmittedTestNanoHostRefusing } from './tail-port-a.js';

/** Uses the real journal and Native writers to test original-placement closure or refusal. */
export async function expectOriginalPlacementClosure(input: {
  readonly coreDb: CoreDb;
  readonly first: SchedulerExecutionAttemptRecord;
  readonly original: WorkerStorageBinding;
  readonly target: Awaited<ReturnType<typeof recordTestNativeRuntimeTarget>>;
  readonly localUserId: string;
  readonly outcome: 'original' | 'foreign' | 'absent' | 'unknown-close' | 'drain-only';
}) {
  const { coreDb, first, original, localUserId, target } = input;
  const owner = currentAdmittedTestNanoHostOwner(coreDb);
  if (!owner || !target.physicalEpoch)
    throw new Error('The test requires its admitted Host owner.');
  const resident = readAdmittedTestNanoHost(coreDb, (sqlite) => {
    const native = { sqlite };
    const session = getWorkerBackendSession(native, first.attemptId);
    if (!session) throw new Error('The App Turn has no admitted backend anchor.');
    const original = readOriginalNanoHostPlacementForAttempt(native, session, 'held');
    const binding = inspectNanoHostAgentSessionContinuity(coreDb, session, native);
    if (!original || !binding) throw new Error('The App Turn has no idle original participant.');
    return { session, binding, original };
  });
  if (!resident) throw new Error('The App Turn original placement cannot be read.');
  const {
    session,
    binding: { reusable: _reusable, ...binding },
    original: { sandboxBindingRef, placement },
  } = resident;
  const workspace = openWorkspaceDb(coreDb.dataRoot, session.workspaceId);
  let sandboxCompatibilityKey: string;
  try {
    sandboxCompatibilityKey = nanoHostSandboxCompatibilityKey(
      requireAgentEnvironmentPackageSnapshot(
        workspace,
        session.workspaceId,
        session.packageSnapshotId
      ).snapshot
    );
  } finally {
    workspace.sqlite.close();
  }
  const claimedAt = new Date().toISOString();
  const authority = {
    target: {
      targetId: target.targetId,
      physicalEpoch: target.physicalEpoch,
      identityId: target.identityId,
      deploymentId: target.deploymentId,
      connectionGeneration: target.connectionGeneration,
    },
    rollback: { sandboxBindingRef, claimedAt },
  };
  const drain = () =>
    claimNanoHostIdleSandboxDrain(
      coreDb,
      {
        sandboxRuntimeId: placement.sandboxRuntimeId,
        sandboxBindingRef,
        sandboxCompatibilityKey,
        runtimeTargetId: target.targetId,
        originPhysicalEpoch: placement.originHostEpochId,
        physicalAbsent: false,
        timestamp: claimedAt,
        incoming: {
          workspaceId: session.workspaceId,
          threadId: session.threadId,
          turnId: session.turnId,
          packageSnapshotId: session.packageSnapshotId,
          backendId: first.backendId,
        },
        bindings: [{ ...binding, lifecycleState: 'open' }],
        replacementStorage: { storageRef: original.storageRef, revision: original.revision },
      },
      { write: owner.writeIdleHarnessDrain, authority }
    );
  const restore = () =>
    restoreNanoHostSandboxAdmissionIfSafe(
      coreDb,
      { sandboxRuntimeId: placement.sandboxRuntimeId },
      { write: owner.writeIdleHarnessDrain, authority }
    );
  const inspect = () => createNanoHostCoreReads(owner).readResident(sandboxBindingRef);

  const unknownClose = input.outcome === 'unknown-close';
  if (input.outcome === 'drain-only') {
    await drain();
    return { sandboxBindingRef, placement };
  }
  if (!unknownClose) {
    // The identical Native restore command must work before closure, but not after issuance.
    await drain();
    await restore();
    expect(inspect()).toMatchObject({ state: 'ready', value: { drain: 'accepting' } });
    await drain();
  }

  const operation = unknownClose ? 'bridge.close' : 'sandbox.delete';
  const requestId = createNanoHostEffectRequest(
    session,
    session.attemptId,
    operation,
    nanoHostCleanupEffectInput(session, session.attemptId)
  ).requestId!;
  const fingerprint = commandInputHash({ requestId });
  const span: ExecutionJournalIntent['span'] = {
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    flags: 0,
    name: 'placement retirement witness',
    kind: 'INTERNAL',
    startTimeUnixNano: BigInt(Date.now()) * 1_000_000n,
    endTimeUnixNano: null,
    status: { code: 'UNSET' },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: { name: 'test', attributes: [], droppedAttributesCount: 0 },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  const triggerActor = { kind: 'user' as const, id: localUserId };
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${requestId}` },
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      workId: requestId,
      fingerprint,
      exclusionRefs: [sandboxBindingRef, placement.originHostEpochId],
      span,
    },
    stepId: `effect:${requestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: { operation, requestId, sequence: null, bindingRef: sandboxBindingRef },
    control: {
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      kind: operation === 'bridge.close' ? 'inspect-cleanup' : 'release',
      target: {
        backendKind: 'openshell',
        targetId: session.runtimeTargetId,
        allocationRef: sandboxBindingRef,
      },
      workId: requestId,
      operationId: requestId,
      attemptId: session.attemptId,
      invocationId: randomUUID(),
      actor: triggerActor,
      inputRefs: [session.packageSnapshotId],
      outputRefs: [],
      fingerprint,
      permittingDecisionRef: null,
      authorityRefs: [sandboxBindingRef],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: BigInt(Date.now() + 30_000) * 1_000_000n,
      physicalFenceRefs: [placement.originHostEpochId],
    },
    span: { ...span, spanId: '3'.repeat(16), parentSpanId: span.spanId },
  };
  const admit = async (proposal: ExecutionJournalIntent) =>
    decodeExecutionJournalInvocation(
      (await publishCoreJournal(coreDb, {
        kind: 'idle-intent',
        backendId: first.backendId,
        attemptId: session.attemptId,
        intentJson: encodeExecutionJournalValue(proposal),
        processWitness: executionJournalProcessWitness(),
        identity: {
          agentSessionId: session.agentSessionId,
          backendKind: 'openshell',
          backendSessionId: session.backendSessionId,
          deploymentId: session.deploymentId,
          packageSnapshotId: session.packageSnapshotId,
          runtimeTargetId: session.runtimeTargetId,
          stagingDirectoryRef: session.stagingDirectoryRef,
          transientProviderInstanceId: session.transientProviderInstanceId,
        },
        package: {
          workspaceId: session.workspaceId,
          threadId: session.threadId,
          turnId: session.turnId,
          agentSessionId: session.agentSessionId,
          triggerActor,
          snapshotId: session.packageSnapshotId,
        },
        originPhysicalEpoch: placement.originHostEpochId,
        sandboxBindingRef,
      }))!
    );
  if (unknownClose) {
    const integration = readAdmittedTestNanoHost(
      coreDb,
      (sqlite) =>
        sqlite
          .prepare(`SELECT sandbox_integration_binding_ref AS ref FROM sandbox_runtime_records
            WHERE sandbox_runtime_id = ?`)
          .get(placement.sandboxRuntimeId) as { ref: string } | undefined
    );
    if (!integration?.ref) throw new Error('The original Sandbox has no admitted Harness route.');
    const body = {
      agentSessionId: binding.agentSessionId,
      agentSessionRuntimeBindingId: binding.agentSessionRuntimeBindingId,
    };
    await queueTestPreparedHarnessOperation(
      coreDb,
      {
        harnessInstanceId: binding.harnessInstanceId,
        operation: 'session.close',
        body,
        timestamp: claimedAt,
      },
      owner.harnessTurnLifecycle
    );
    const close = await owner.harnessTurnLifecycle.dispatch({
      sandboxIntegrationBindingRef: integration.ref,
      now: () => new Date().toISOString(),
    });
    if (!close) throw new Error('Expected the original idle Harness close.');
    expect(close).toMatchObject({ operation: 'session.close', body });
    await markNanoHostHarnessOperationUnknown(owner, {
      harnessBindingRef: binding.harnessBindingRef,
      operationId: close.operationId,
      timestamp: new Date().toISOString(),
    });
    const assertUnknownClose = () => {
      expect(
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          sqlite
            .prepare(`SELECT operation, operation_state AS state, result_json AS result,
              active_turn_count AS activeTurns FROM harness_instance_records
              WHERE harness_instance_id = ? AND operation_id = ?`)
            .get(binding.harnessInstanceId, close.operationId)
        )
      ).toEqual({ operation: 'session.close', state: 'unknown', result: null, activeTurns: 0 });
    };
    assertUnknownClose();
    // The original writer drained this resident, but the same Epoch does not prove absence.
    await expect(
      admit(intent),
      'same-Epoch idle-intent must refuse the unknown close'
    ).rejects.toThrow('Core idle cleanup resident is stale or has live work.');
    expect(
      readCorePlacementRetirement(coreDb, sandboxBindingRef, placement.sandboxRuntimeId)
    ).toBeNull();
    return { sandboxBindingRef, placement, assertUnknownClose };
  }
  const admitted = await admit(intent);
  expect(admitted.carriage.placementRetirement).toMatchObject({
    version: 1,
    placementRef: placement.sandboxRuntimeId,
  });
  const retry = await admit({
    ...intent,
    control: { ...intent.control, invocationId: randomUUID() },
  });
  expect(retry.carriage).toEqual(admitted.carriage);
  expect(retry.control.invocationId).toBe(admitted.control.invocationId);
  const reopened = openCoreReadDb(coreDb.dataRoot);
  try {
    expect(
      readCorePlacementRetirement(reopened, sandboxBindingRef, placement.sandboxRuntimeId)?.ref
    ).toEqual(admitted.ref);
  } finally {
    reopened.sqlite.close();
  }
  await restore();
  expect(inspect()).toMatchObject({ state: 'ready', value: { drain: 'draining' } });

  const readAbsence = () =>
    readAdmittedTestNanoHostRefusing(coreDb, (sqlite) =>
      requireCorePlacementWriterAbsence(coreDb, { sqlite }, session.attemptId, sandboxBindingRef)
    );
  expect(readAbsence).toThrow(
    'Placement writer absence requires the exact consumed physical Delete.'
  );
  if (input.outcome === 'absent') return { sandboxBindingRef, placement };
  // The modeled external result enters the real Core consumption owner. The logical address is
  // a valid historical ACK shape, but cannot prove this physical writer gone.
  const result = {
    state: 'deleted',
    sandboxId:
      input.outcome === 'foreign'
        ? nanoHostSandboxIdFromBackendSessionId(session.backendSessionId)
        : placement.providerAddress,
  };
  expect(placement.providerAddress).not.toBe(
    nanoHostSandboxIdFromBackendSessionId(session.backendSessionId)
  );
  await publishCoreJournal(coreDb, {
    kind: 'idle-settle',
    state: 'completed',
    resultFingerprint: commandInputHash(result),
    intentJson: encodeExecutionJournalValue({
      ...intent,
      control: admitted.control,
      carriage: admitted.carriage,
    }),
    processWitness: executionJournalProcessWitness(),
  });
  if (input.outcome === 'foreign') {
    expect(readAbsence).toThrow(
      'Placement writer absence requires the exact consumed physical Delete.'
    );
  } else {
    expect(readAbsence()).toMatchObject({ absence: 'delete', original: { placement } });
  }
  return { sandboxBindingRef, placement };
}
