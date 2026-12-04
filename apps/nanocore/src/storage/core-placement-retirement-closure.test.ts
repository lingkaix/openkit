// openkit-test-platform: posix
// OPUS-TA TA-1 (A6.3 incoming-claim hold). Tests first: see ledgers/opus-ta.md for the
// barrier, receiver count and single take-out of each case. The A6.4(a) positive closure
// member is OPEN there: it needs the C1 first-Create producer and send-owner evidence.
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import {
  createNanoHostEffectRequest,
  nanoHostCleanupEffectInput,
} from '../runtime/nanohost-effect-identity.js';
import { readNanoHostOriginalSandboxBinding } from '../runtime/nanohost-original-placement.js';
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

// Fixture copied unchanged from the approved A8 retire unit (core-idle-retirement-admission.test.ts
// at bdbed48c3): real typed A4 claim, real enrolled Host, real Native idle admission. It is local
// to that test file, and TA may not edit existing tests.
/** Creates the real admitted original claim; only the never-delivered preparation/drain is modeled. */
async function createIdleCleanupFixture() {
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
  /** Reads the admitted original claim through its retained Volume and Thread slot. */
  const readOriginal = () =>
    readAdmittedTestNanoHost(
      coreDb,
      (sqlite) =>
        readNanoHostOriginalSandboxBinding(
          { sqlite },
          {
            storageRef: reserved.storageRef,
            workSlotRef: reserved.contributors[0]!.workSlotRef,
            attachmentGeneration: reserved.attachmentGeneration,
          }
        )!
    );
  const original = readOriginal();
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
  const cleanupInput = nanoHostCleanupEffectInput(identity, attemptId);
  const request = createNanoHostEffectRequest(identity, attemptId, 'sandbox.delete', cleanupInput);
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
    sandboxId: cleanupInput.sandboxId,
  };
  return {
    coreDb,
    LOCAL_USER_ID,
    workspaceId,
    attemptId,
    attempt,
    hostId,
    target,
    identity,
    reserved,
    original,
    readOriginal,
    request,
    deadline,
    intent,
    input,
  };
}

type Fixture = Awaited<ReturnType<typeof createIdleCleanupFixture>>;

/** Counts Core idle-cleanup roots; a physical bridge.close/Delete dispatch needs one first. */
function idleRoots(coreDb: Fixture['coreDb']): unknown {
  return coreDb.sqlite
    .prepare('SELECT count(*) FROM control_executions WHERE definition_version=?')
    .pluck()
    .get(CORE_IDLE_CLEANUP_EXECUTION_DEFINITION);
}

/** Raw original claim and A4 binding rows: drain, release pointer, writer and revision. */
function readOriginalClaimRows(f: Fixture) {
  return readAdmittedTestNanoHost(f.coreDb, (sqlite) => ({
    claim: sqlite
      .prepare(
        `SELECT writer_generation AS writerGeneration, drain_state AS drainState,
          release_proof_ref AS releaseProofRef
         FROM sandbox_runtime_records WHERE sandbox_runtime_id = ?`
      )
      .get(f.original.placement.sandboxRuntimeId) as Record<string, unknown>,
    binding: sqlite
      .prepare(
        `SELECT revision, state, attachment_generation AS attachmentGeneration
         FROM worker_storage_bindings WHERE storage_ref = ?`
      )
      .get(f.reserved.storageRef) as Record<string, unknown>,
  }));
}

/** Real incoming Turn attempt on the same Thread, open and not yet accepted by its backend. */
function recordIncomingClaim(f: Fixture, suffix: string) {
  const turnId = testEntityId('tu', `turn_${suffix}`);
  const agentSessionId = testEntityId('as', `as_${suffix}`);
  const entry = createSchedulerAdmissionEntry(f.coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: f.LOCAL_USER_ID },
    queueEntryId: `queue_${suffix}`,
    requestId: testEntityId('tu', `request_${suffix}`).slice(3),
    requestedAgentId: 'agent_codex_host',
    workspaceId: f.workspaceId,
    threadId: f.attempt.threadId,
    turnId,
    inputRef: schedulerFixtureInput(f.workspaceId, turnId, `Run ${suffix}`),
    now: () => new Date(Date.now() - 3_000).toISOString(),
  });
  const attemptId = testEntityId('attempt', `lease_${suffix}`);
  recordTestExecutionAttempt(f.coreDb, {
    entry,
    attemptId,
    agentSessionId,
    inputRef: `aepsnap_${turnId}_${agentSessionId}`,
    bindingRef: `lease-binding:lease_${suffix}`,
    sessionCompatibilityKey: 'sha256:restart-fixture',
    now: () => new Date(Date.now() - 2_000).toISOString(),
  });
  const incoming = attempts.requireSchedulerExecutionAttempt(f.coreDb, attemptId);
  expect(incoming).toMatchObject({
    phase: 'open',
    disposition: 'not_accepted',
    operationId: null,
    deadline: null,
    agentSessionId,
  });
  return {
    attemptId,
    workspaceId: incoming.workspaceId,
    threadId: incoming.threadId,
    turnId: incoming.turnId,
    agentSessionId,
  };
}

// A6.3 control for the case below: the same real incoming claim, unchanged, admits the original
// retirement once. Receivers: idle roots 1. Guards the deciding case against a refuse-all fix.
it('A6.3 control: an unchanged incoming claim admits the original retirement once', async () => {
  const f = await createIdleCleanupFixture();
  const claim = recordIncomingClaim(f, 'incoming_claim_control');
  await expect(
    publishCoreJournal(f.coreDb, { ...f.input, incomingRetirementClaim: claim })
  ).resolves.toEqual(expect.any(String));
  expect(idleRoots(f.coreDb)).toBe(1);
});

// A6.3 deciding. Barrier: after the Factory read the claim as not accepted and before the Native
// intent transaction, the incoming attempt records a submission that may already be effective.
// Receivers: Core idle intents 0 (an intent count, not a physical dispatch count);
// claim drain/pointer/writer and A4 binding revision/state/generation unchanged.
// Single take-out: delete only the incoming-claim recheck inside the intent transaction
// (core-journal-native.ts `if (claim) {...}`) -> rejects.toThrow is red (one intent written).
// Any refusal through the owner interface passes; the diagnostic text is not the contract.
it('A6.3 holds retirement when the incoming claim gains a possibly effective operation first', async () => {
  const f = await createIdleCleanupFixture();
  const claim = recordIncomingClaim(f, 'incoming_claim_late_effect');
  attempts.recordSchedulerExecutionOperation(f.coreDb, {
    attemptId: claim.attemptId,
    operationId: 'incoming-late-first-effect',
    submission: true,
  });
  const before = readOriginalClaimRows(f);
  await expect(
    publishCoreJournal(f.coreDb, { ...f.input, incomingRetirementClaim: claim })
  ).rejects.toThrow();
  expect(idleRoots(f.coreDb)).toBe(0);
  expect(readOriginalClaimRows(f)).toEqual(before);
  expect(f.readOriginal()).toEqual(f.original);
});
