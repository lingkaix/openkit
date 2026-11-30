// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  decodeExecutionJournalIntent,
  decodeExecutionJournalInvocation,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  readExecutionJournalInvocation,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import { createNanoHostEffectRequest } from '../runtime/nanohost-effect-identity.js';
import { readNanoHostOriginalSandboxBinding } from '../runtime/nanohost-harness-records.js';
import { createNanoHostPlacementRetirementReceipt } from '../runtime/nanohost-placement-retirement.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import { createAndReserveWorkerStorageAttachment } from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';

it('admits typed canonical retirement once and returns its first actual ref after reopen', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-core-retire-admission-'));
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const LOCAL_USER_ID = ensureLocalUser(coreDb);
  await createDemoStore({ dataRoot });
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId: LOCAL_USER_ID, workspaceId });
  const suffix = 'canonical_retire_admission';
  const suffixEntry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: LOCAL_USER_ID },
    queueEntryId: `queue_${suffix}`,
    requestId: testEntityId('tu', `request_${suffix}`).slice(3),
    requestedAgentId: 'agent_codex_host',
    workspaceId,
    threadId: testEntityId('th', `th_${suffix}`),
    turnId: testEntityId('tu', `turn_${suffix}`),
    inputRef: schedulerFixtureInput(
      workspaceId,
      testEntityId('tu', `turn_${suffix}`),
      `Run ${suffix}`
    ),
    now: () => new Date(Date.now() - 5_000).toISOString(),
  });
  recordTestExecutionAttempt(coreDb, {
    entry: suffixEntry,
    attemptId: testEntityId('attempt', `lease_${suffix}`),
    agentSessionId: testEntityId('as', `as_${suffix}`),
    inputRef: `aepsnap_${testEntityId('tu', `turn_${suffix}`)}_${testEntityId('as', `as_${suffix}`)}`,
    bindingRef: `lease-binding:lease_${suffix}`,
    sessionCompatibilityKey: 'sha256:restart-fixture',
    now: () => new Date(Date.now() - 4_000).toISOString(),
  });
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  const hostId = testEntityId('host', suffix);
  const target = await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
    deploymentId: readDataRootLayoutMarker(coreDb.dataRoot).deploymentId,
    identityId: hostId,
  });
  const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
  await owner.enrollTransport({
    kind: 'enroll',
    actor: { kind: 'local', userId: LOCAL_USER_ID },
    record: {
      tokenId: testEntityId('nhtok', suffix),
      tokenHash: `sha256:${'a'.repeat(64)}`,
      ownerNanoHostIdentityId: hostId,
      deploymentId: target.deploymentId,
      responsibleServerAdminActorId: LOCAL_USER_ID,
      expiresAt: '2099-01-01T00:00:00.000Z',
    },
  });
  const identity = {
    agentSessionId: attempt.agentSessionId!,
    backendKind: 'openshell' as const,
    backendSessionId: `nh-${'e'.repeat(16)}-${'f'.repeat(16)}`,
    deploymentId: target.deploymentId,
    packageSnapshotId: attempt.inputRef!,
    runtimeTargetId: target.targetId,
    stagingDirectoryRef: 'canonical-retire-staging',
    transientProviderInstanceId: null,
  };
  await recordWorkerBackendSessionMaterializing(coreDb, {
    identity,
    lineage: {
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      turnId: attempt.turnId,
    },
    sandboxBindingRef: attempt.bindingRef!,
    backendVersion: 'test',
    backendLineage: { kind: 'reference', imageRef: 'registry.example/original-worker' },
  });
  const reserved = await createAndReserveWorkerStorageAttachment(
    coreDb,
    {
      agentSessionId: attempt.agentSessionId!,
      authorizeContributor: () => true,
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      purpose: 'work',
      responsibleUserId: LOCAL_USER_ID,
      layout: {
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'amd64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
    },
    {
      attemptId,
      target,
      read: owner.read,
      write: owner.writeStorageAttachment,
      authorizeContributor: () => true,
      isCurrentAttempt: () =>
        attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase === 'open',
      placement: {
        createOperationId: 'canonical-original-create',
        createPayloadDigest: `sha256:${'b'.repeat(64)}`,
        createPrincipalRef: LOCAL_USER_ID,
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerGatewayRef: 'fixture-original-gateway',
        providerWorkspace: 'fixture-original-workspace',
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection: {
          sandboxBindingRef: attempt.bindingRef!,
          sandboxIntegrationBindingRef: 'canonical-original-integration',
          sandboxCompatibilityKey: `sha256:${'c'.repeat(64)}`,
          imageDigest: `sha256:${'d'.repeat(64)}`,
          environmentClass: 'fixture',
          maxOpenSessions: 2,
          maxHarnesses: 2,
          maxActiveTurns: 1,
        },
      },
    }
  );
  const original = readAdmittedTestNanoHost(
    coreDb,
    (sqlite) => readNanoHostOriginalSandboxBinding({ sqlite }, attempt.bindingRef!)!
  );
  expect(original.placement.writerGeneration).toBe(reserved.attachmentGeneration);
  expect(original.placement.providerAddress).not.toBe(`nh-${'e'.repeat(16)}`);
  expect(original.placement.releaseProofRef).toBeNull();
  // No provider Create or Worker was delivered. Close only that Core preparation; the A4 claim stays held.
  attempts.recordSchedulerExecutionOperation(coreDb, {
    attemptId,
    operationId: 'canonical-original-create',
    submission: false,
  });
  const closing = attempts.markSchedulerExecutionAttemptClosing(coreDb, {
    attemptId,
    cause: 'turn-start-failed',
  });
  attempts.closeSchedulerExecutionAttemptWithFence(coreDb, {
    correlation: attempts.schedulerExecutionCorrelation(closing),
    fenceRef: 'fixture-never-delivered-preparation',
    proof: {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    },
  });
  // Model the existing ingress-drain projection, not physical absence or writer release.
  mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
    sqlite
      .prepare(
        "UPDATE sandbox_runtime_records SET drain_state='draining' WHERE sandbox_runtime_id=?"
      )
      .run(original.placement.sandboxRuntimeId)
  );
  const request = createNanoHostEffectRequest(identity, attemptId, 'sandbox.delete', {
    attemptId,
    sandboxId: original.placement.providerAddress,
  });
  const deadline = BigInt(Date.now() + 60_000) * 1_000_000n;
  const span: ExecutionJournalIntent['span'] = {
    traceId: '1'.repeat(32),
    spanId: '2'.repeat(16),
    flags: 0,
    name: 'canonical-retire-admission',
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
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: { owner: { kind: 'server' }, executionId: `idle-cleanup:${request.requestId}` },
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      workId: request.requestId!,
      fingerprint: commandInputHash({ requestId: request.requestId }),
      exclusionRefs: [original.sandboxBindingRef, original.placement.originHostEpochId],
      span,
    },
    stepId: `effect:${request.requestId}`,
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: {
      operation: 'sandbox.delete',
      requestId: request.requestId!,
      sequence: null,
      bindingRef: original.sandboxBindingRef,
    },
    control: {
      definitionVersion: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
      kind: 'release',
      target: {
        backendKind: 'openshell',
        targetId: target.targetId,
        allocationRef: original.sandboxBindingRef,
      },
      workId: request.requestId!,
      operationId: request.requestId!,
      attemptId,
      invocationId: randomUUID(),
      actor: { kind: 'user', id: LOCAL_USER_ID },
      inputRefs: [attempt.inputRef!],
      outputRefs: [],
      fingerprint: commandInputHash({ requestId: request.requestId }),
      permittingDecisionRef: null,
      authorityRefs: [attempt.bindingRef!],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: deadline,
      physicalFenceRefs: [original.placement.originHostEpochId],
    },
    span: { ...span, spanId: '3'.repeat(16), parentSpanId: span.spanId },
  };
  const input = {
    kind: 'idle-intent' as const,
    intentJson: encodeExecutionJournalValue(intent),
    processWitness: executionJournalProcessWitness(),
    backendId: 'nanohost',
    attemptId,
    identity,
    package: {
      workspaceId: attempt.workspaceId,
      threadId: attempt.threadId,
      turnId: attempt.turnId,
      agentSessionId: attempt.agentSessionId!,
      triggerActor: { kind: 'user' as const, id: LOCAL_USER_ID },
      snapshotId: attempt.inputRef!,
    },
    originPhysicalEpoch: original.placement.originHostEpochId,
    sandboxBindingRef: original.sandboxBindingRef,
    sandboxId: original.placement.providerAddress,
  };
  const receipt = createNanoHostPlacementRetirementReceipt({
    requestId: request.requestId!,
    operation: 'sandbox.delete',
    hostId,
    deploymentId: target.deploymentId,
    placement: original.placement,
  });
  const callerMarkedIntent = {
    ...intent,
    carriage: { ...intent.carriage, placementRetirement: receipt },
  };
  // A known retained shape must survive decoding; constructing its digest is not a closure decision.
  expect(
    decodeExecutionJournalIntent(encodeExecutionJournalValue(callerMarkedIntent)).carriage
      .placementRetirement
  ).toEqual(receipt);
  expect(() =>
    decodeExecutionJournalIntent(
      encodeExecutionJournalValue({
        ...callerMarkedIntent,
        carriage: {
          ...callerMarkedIntent.carriage,
          placementRetirement: { ...receipt, version: 2 },
        },
      })
    )
  ).toThrow();
  await expect(
    publishCoreJournal(coreDb, {
      ...input,
      intentJson: encodeExecutionJournalValue(callerMarkedIntent),
    })
  ).rejects.toMatchObject({ commit: 'not-committed' });
  expect(
    coreDb.sqlite
      .prepare('SELECT count(*) FROM control_executions WHERE definition_version=?')
      .pluck()
      .get(CORE_IDLE_CLEANUP_EXECUTION_DEFINITION)
  ).toBe(0);
  await expect(
    publishCoreJournal(coreDb, {
      ...input,
      predecessor: {
        revision: 1,
        ref: {
          execution: {
            owner: { kind: 'server' },
            executionId: 'idle-cleanup:unrelated-original',
          },
          stepId: 'effect:unrelated-original',
        },
      },
    })
  ).rejects.toThrow('Idle cleanup predecessor changed before delete admission.');
  await expect(
    publishCoreJournal(coreDb, {
      ...input,
      incomingRetirementClaim: {
        attemptId,
        workspaceId: attempt.workspaceId,
        threadId: attempt.threadId,
        turnId: attempt.turnId,
        agentSessionId: attempt.agentSessionId,
      },
    })
  ).rejects.toThrow('Incoming retirement claim changed before idle cleanup.');
  const peerSuffix = 'canonical_retire_unresolved_peer';
  const peerSuffixEntry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: LOCAL_USER_ID },
    queueEntryId: `queue_${peerSuffix}`,
    requestId: testEntityId('tu', `request_${peerSuffix}`).slice(3),
    requestedAgentId: 'agent_codex_host',
    workspaceId,
    threadId: attempt.threadId,
    turnId: testEntityId('tu', `turn_${peerSuffix}`),
    inputRef: schedulerFixtureInput(
      workspaceId,
      testEntityId('tu', `turn_${peerSuffix}`),
      `Run ${peerSuffix}`
    ),
    now: () => new Date(Date.now() - 5_000).toISOString(),
  });
  recordTestExecutionAttempt(coreDb, {
    entry: peerSuffixEntry,
    attemptId: testEntityId('attempt', `lease_${peerSuffix}`),
    agentSessionId: testEntityId('as', `as_${peerSuffix}`),
    inputRef: `aepsnap_${testEntityId('tu', `turn_${peerSuffix}`)}_${testEntityId('as', `as_${peerSuffix}`)}`,
    bindingRef: `lease-binding:lease_${peerSuffix}`,
    sessionCompatibilityKey: 'sha256:restart-fixture',
    now: () => new Date(Date.now() - 4_000).toISOString(),
  });
  const peer = attempts.requireSchedulerExecutionAttempt(
    coreDb,
    testEntityId('attempt', `lease_${peerSuffix}`)
  );
  const peerMaterialization = recordWorkerBackendSessionMaterializing(coreDb, {
    identity: {
      ...identity,
      agentSessionId: peer.agentSessionId!,
      packageSnapshotId: peer.inputRef!,
      backendSessionId: `nh-${'e'.repeat(16)}-${'0'.repeat(16)}`,
      stagingDirectoryRef: 'canonical-retire-peer-staging',
    },
    lineage: { workspaceId: peer.workspaceId, threadId: peer.threadId, turnId: peer.turnId },
    sandboxBindingRef: peer.bindingRef!,
    backendVersion: 'test',
    backendLineage: { kind: 'reference', imageRef: 'registry.example/original-worker' },
  });
  await expect(peerMaterialization).resolves.toMatchObject({ attemptId: peer.attemptId });
  // No route yet correlates this live contributor to a different incarnation. Unknown must hold.
  await expect(publishCoreJournal(coreDb, input)).rejects.toThrow(
    'Core idle cleanup resident is stale or has live work.'
  );
  attempts.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
    attemptId: peer.attemptId,
    noOutstandingEffects: true,
    cause: 'turn-start-failed',
  });
  const publication = publishCoreJournal(coreDb, input);
  await expect(publication).resolves.toEqual(expect.any(String));
  const first = await publication;
  const before = readExecutionJournalInvocation(coreDb, {
    execution: intent.execution.ref,
    stepId: intent.stepId,
  });
  const actual = decodeExecutionJournalInvocation(first!);
  expect(actual.ref).toEqual(before.ref);
  expect(actual.control).toEqual(before.control);
  expect(actual.clock).toEqual(before.clock);
  expect(actual.carriage).toEqual(before.carriage);
  expect(actual.carriage.placementRetirement).toBeUndefined();
  expect(
    decodeExecutionJournalInvocation(
      encodeExecutionJournalValue({
        ...actual,
        carriage: { ...actual.carriage, placementRetirement: receipt },
      })
    ).carriage.placementRetirement
  ).toEqual(receipt);
  expect(before.control.deadlineUnixNano).toBe(deadline);
  expect(before.control.authorityRefs).toEqual(
    expect.arrayContaining([hostId, original.placement.sandboxRuntimeId, reserved.storageRef])
  );
  const alternative = 'e'.repeat(64);
  const proposal = {
    ...intent,
    execution: {
      ...intent.execution,
      ref: { ...intent.execution.ref, executionId: `idle-cleanup:${alternative}` },
      workId: alternative,
    },
    stepId: `effect:${alternative}`,
    carriage: { ...intent.carriage, requestId: alternative },
    control: {
      ...intent.control,
      workId: alternative,
      operationId: alternative,
      invocationId: randomUUID(),
      deadlineUnixNano: deadline + 1_000_000_000n,
    },
  };
  const reopened = openCoreDb(coreDb.dataRoot);
  try {
    expect(
      await publishCoreJournal(reopened, {
        ...input,
        intentJson: encodeExecutionJournalValue(proposal),
      })
    ).toBe(first);
    const after = readExecutionJournalInvocation(reopened, {
      execution: intent.execution.ref,
      stepId: intent.stepId,
    });
    expect(after.ref).toEqual(before.ref);
    expect(after.control).toEqual(before.control);
    expect(after.clock).toEqual(before.clock);
    expect(after.carriage).toEqual(before.carriage);
    await expect(
      publishCoreJournal(reopened, { ...input, sandboxId: 'not-the-original-provider-address' })
    ).rejects.toThrow('Idle cleanup address conflicts with its original claim.');
    await expect(
      publishCoreJournal(reopened, {
        ...input,
        intentJson: encodeExecutionJournalValue({
          ...proposal,
          control: { ...proposal.control, inputRefs: ['different-original-package'] },
        }),
      })
    ).rejects.toThrow('Original idle cleanup invocation conflicts with its provenance.');
    expect(
      reopened.sqlite
        .prepare('SELECT count(*) FROM control_executions WHERE definition_version=?')
        .pluck()
        .get(CORE_IDLE_CLEANUP_EXECUTION_DEFINITION)
    ).toBe(1);
    expect(
      readAdmittedTestNanoHost(reopened, (sqlite) =>
        readNanoHostOriginalSandboxBinding({ sqlite }, original.sandboxBindingRef)
      )
    ).toEqual(original);
  } finally {
    reopened.sqlite.close();
  }
});
