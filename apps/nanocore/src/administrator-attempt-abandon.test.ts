import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from './app.js';
import { listServerAuditEvents } from './audit-events.js';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from './auth/access-token-store.js';
import { createBetterAuth } from './auth/better-auth.js';
import { ensureLocalUser } from './auth/identity.js';
import {
  authorizeWorkspace,
  isCurrentDeploymentAdministrator,
} from './auth/operation-authorizer.js';
import {
  acceptSchedulerExecutionObservation,
  createSchedulerExecutionAttempt,
  markSchedulerExecutionAttemptClosing,
  requireSchedulerExecutionAttempt,
} from './runtime/execution-attempt-records.js';
import {
  createExecutionStepJournalReader,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from './runtime/execution-journal.js';
import type { ExecutionJournalIntent } from './runtime/execution-step-journal.js';
import {
  endWorkerTurnJournalStep,
  prepareWorkerTurnJournalIntents,
} from './runtime/worker-governance-turn-executor.js';
import { createSchedulerAdmissionEntry } from './scheduler-records.js';
import { createAttemptAbandonmentStorage } from './storage/attempt-abandonment.test-support.js';
import { commandInputHash } from './storage/control-store-input.js';
import { shutdownControlStoreWorkerClient } from './storage/control-store-worker-client.js';
import { hashNanoHostFinalDecision } from './storage/control-store-worker-protocol.js';
import {
  type NanoHostRecoveryReleaseInput,
  nanoHostTerminalReleaseWorkspaceStep,
} from './storage/core-journal-native.js';
import { serverStoragePath } from './storage/db.js';
import {
  type NanoHostRecoveryMutation,
  readNanoHostRecoveryLease,
} from './storage/nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from './storage/nanohost-submitted-lease.js';
import {
  openAdmittedTestNanoHost,
  reopenAdmittedTestNanoHost,
} from './test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from './test-support/agent-environment.js';
import {
  controlWorkerReply,
  controlWorkerRequest,
} from './test-support/control-native-transport.js';
import { testEntityId } from './test-support/entity-ids.js';
import { submitTestNanoHostWorkerLease } from './test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from './test-support/scheduler-admissions.js';
import { createTestStore } from './test-support/store.js';
import { admitTestWorkerTurn } from './test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';

const OPERATION = 'administration.attempt-abandon';
const PATH = `/api/app/operations/${OPERATION}`;
// Scheduler placement compares the complete storage identity, not a volume: presentation prefix.
const VOLUME_SCOPE = 'outside-release';
const REQUEST_PREFIX = '00000000-0000-4000-8000-00000000c3';

const workerMessageGate = vi.hoisted(() => ({
  gate: undefined as SharedArrayBuffer | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { attemptAbandonmentWorker } = await import(
    './storage/attempt-abandonment.test-support.js'
  );
  return {
    ...actual,
    Worker: attemptAbandonmentWorker(actual.Worker, () => workerMessageGate.gate),
  };
});

/** Gives each fixture occurrence a stable, valid span identity without changing its trace. */
function releaseSpanId(label: string): string {
  return sha256CanonicalJson(label).slice(0, 16);
}

/** Owner-produced variations and explicit faults used by the public refusal matrix. */
interface FixtureOptions {
  readonly transcript?: 'waived-loss' | 'failed-export' | 'unknown-unproven';
  readonly fence?: boolean;
  readonly mismatchedTargetProof?: boolean;
  readonly omitOutputWriter?: boolean;
  readonly ownerUnavailable?: boolean;
  readonly acceptedFinal?: 'matching' | 'wrong-stop-reason';
  readonly workerBarrier?: boolean;
}

/** Original admitted identities, explicit selection, and the expected surviving writer scopes. */
interface AttemptPrestate {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly serverExecutionId: string;
  readonly evidenceStepId: string;
  readonly evidenceHandoffRef: string;
  readonly expectedRevision: number;
  readonly coveredScopeRefs: readonly string[];
  readonly originalScopeRefs: readonly string[];
  readonly remainingScopeRefs: readonly string[];
  readonly request: {
    readonly attemptId: string;
    readonly expectedRevision: number;
    readonly scopes: readonly {
      readonly scopeRef: string;
      readonly missingHandoffRefs: readonly string[];
    }[];
  };
}

/** Builds the original admitted grant, Workspace handoff history, loss proof, fence, and cleaning evidence. */
async function attemptAbandonmentFixture(options: FixtureOptions = {}) {
  const transcript = options.transcript ?? 'waived-loss';
  const failedExport = transcript === 'failed-export';
  const fence = !failedExport && (options.fence ?? true);
  // Failed export is distinct from governed-loss recovery with retained collection receipts.
  const proveTranscriptLoss = transcript === 'waived-loss';
  const hasLossInspection = proveTranscriptLoss || transcript === 'unknown-unproven';
  const closeWorkspace = fence && hasLossInspection;
  const dataRoot = mkdtempSync(join(tmpdir(), 'attempt-abandon-route-'));
  const gate =
    options.workerBarrier === true
      ? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4)
      : undefined;
  if (gate) workerMessageGate.gate = gate;
  const storage = await createAttemptAbandonmentStorage(dataRoot);
  let coreDb = storage.coreDb;
  await ensureLocalUser(coreDb);
  const auth = createBetterAuth(coreDb, { env: { BETTER_AUTH_URL: 'http://localhost:3000' } });
  /** Uses the real HTTP session entry; credentials remain inside this fixture. */
  async function signUp(label: string) {
    const response = await auth.handler(
      new Request('http://localhost:3000/api/auth/sign-up/email', {
        method: 'POST',
        headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
        body: JSON.stringify({
          name: label,
          email: `${label}@example.test`,
          password: randomUUID(),
        }),
      })
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(';')[0])
      .join('; ');
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    expect(session?.user.id === body.user.id).toBe(true);
    return { userId: body.user.id as string, email: `${label}@example.test`, cookie };
  }
  const administrator = await signUp('abandon-administrator');
  const adminUserId = administrator.userId;
  const store = createTestStore({ dataRoot });
  const workspaceRecord = await store.createWorkspace('Administrator attempt abandonment');
  const workspaceId = workspaceRecord.id;
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: adminUserId });
  const nanoHostStorage = await openAdmittedTestNanoHost(coreDb);
  const workspace = storage.openWorkspace(workspaceId);
  const actor = { kind: 'user' as const, id: adminUserId };
  const pkg = await recordTestAgentEnvironmentPackage(workspace, {
    suffix: 'attempt_abandonment_route',
    triggerActor: actor,
    workspaceInputIds: [],
  });
  const { turnId, threadId, launchId } = pkg.scope;
  const admission = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue-attempt-abandon-${randomUUID()}`,
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Original abandoned worker input.'),
    triggerActor: actor,
    requestedAgentId: pkg.agent.agentId,
    workerStorageChoice: {
      kind: 'selected',
      storageRef: VOLUME_SCOPE,
      expectedRevision: 1,
      goalId: null,
      taskId: null,
      purpose: 'work',
    },
  });
  const bindingRef = `attempt-abandon-binding-${randomUUID()}`;
  const scopeRefs = [
    `workspace:${workspaceId}`,
    `thread:${threadId}`,
    `turn:${turnId}`,
    `session:${launchId}`,
    VOLUME_SCOPE,
  ];
  const attempt = await submitTestNanoHostWorkerLease(
    coreDb,
    admission,
    bindingRef,
    {
      launchId,
      packageSnapshotId: pkg.snapshotId,
      workerControlTokenHash: 'a'.repeat(64),
      workerInferenceTokenHash: 'b'.repeat(64),
      workerCapabilityTokenHash: 'c'.repeat(64),
    },
    {
      nativePath: serverStoragePath(dataRoot, 'nanohost'),
      exclusionRefs: scopeRefs,
    }
  );
  const retained = readRetainedNanoHostSubmission(coreDb, attempt.attemptId);
  if (!retained) throw new Error('Fixture has no retained NanoHost submission.');
  const { grant } = retained.lease;
  storage.recordVolumeWriter(grant.execution, adminUserId, VOLUME_SCOPE);
  const successorTurnId = testEntityId('tu', 'attempt-abandon-release-successor');
  const successorEntry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue-successor-${randomUUID()}`,
    workspaceId,
    threadId,
    turnId: successorTurnId,
    inputRef: schedulerFixtureInput(workspaceId, successorTurnId, 'Successor Turn.'),
    triggerActor: actor,
    requestedAgentId: pkg.agent.agentId,
  });
  const conflictTurnId = testEntityId('tu', 'attempt-abandon-volume-conflict-successor');
  const conflictEntry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    queueEntryId: `queue-volume-conflict-${randomUUID()}`,
    workspaceId,
    threadId,
    turnId: conflictTurnId,
    inputRef: schedulerFixtureInput(workspaceId, conflictTurnId, 'Conflicting Volume successor.'),
    triggerActor: actor,
    requestedAgentId: pkg.agent.agentId,
    workerStorageChoice: {
      kind: 'selected',
      storageRef: VOLUME_SCOPE,
      expectedRevision: 1,
      goalId: null,
      taskId: null,
      purpose: 'work',
    },
  });
  const target = storage.target(`test-target-${turnId}`);
  if (!target) throw new Error('Fixture has no admitted NanoHost target.');
  const physicalAt = new Date(Date.parse(attempt.createdAt) + 3_000).toISOString();
  const fenceRef = `worker-backend:${attempt.attemptId}:${physicalAt}`;
  if (options.acceptedFinal || failedExport) {
    await store.createThread(workspaceId, 'Original worker', threadId);
    await store.createTurn(workspaceId, threadId, 'Original abandoned worker input.', actor, null, {
      turnId,
      ...(failedExport
        ? { agentId: pkg.agent.agentId, executorKind: 'worker', status: 'pending' }
        : {}),
    });
  }
  if (failedExport) {
    admitTestWorkerTurn(store, store.getTurnById(turnId), launchId, {
      attemptId: attempt.attemptId,
      environmentPackageSnapshotId: pkg.snapshotId,
    });
  }
  if (options.acceptedFinal) {
    await nanoHostStorage.value.owner.workerControlFinalStatus({
      lineage: {
        workspaceId,
        threadId,
        turnId,
        launchId,
        packageSnapshotId: pkg.snapshotId,
        requestId: null,
      },
      sandboxBindingRef: bindingRef,
      tokenHash: 'a'.repeat(64),
      payload: {
        sequence: 2,
        acceptedAt: new Date(Date.parse(attempt.createdAt) + 1_000).toISOString(),
        eventAcceptedAt: new Date(Date.parse(attempt.createdAt) + 1_001).toISOString(),
        terminalData: { status: 'completed', stopReason: 'end_turn', evidenceManifestDigests: {} },
      },
    });
    await store.completeTurn(
      turnId,
      { status: 'completed', completedAt: physicalAt },
      {
        stopReason: options.acceptedFinal === 'matching' ? 'completed' : 'length',
      }
    );
  }
  const [materialize, terminal, release] = await prepareWorkerTurnJournalIntents(
    workspace,
    pkg,
    attempt,
    {
      backendKind: 'nanohost',
      targetId: target.targetId,
      allocationRef: bindingRef,
    }
  );
  if (!materialize || !terminal || !release)
    throw new Error('Fixture has no original Workspace intents.');
  const consumeKey = {
    harnessBindingRef: 'attempt-abandon-harness-binding',
    operationId: 'd'.repeat(64),
    sequence: 1,
    resultFingerprint: 'e'.repeat(64),
  };
  const workspaceIntent = (
    stepId: string,
    kind: ExecutionJournalIntent['control']['kind'],
    operation: string
  ): ExecutionJournalIntent => ({
    ...materialize,
    stepId,
    control: { ...materialize.control, kind, invocationId: stepId },
    carriage: { ...materialize.carriage, operation },
    span: { ...materialize.span, spanId: releaseSpanId(stepId) },
  });
  const output = workspaceIntent('release-output', 'collect', 'worker.collect.publication');
  const evidence = workspaceIntent('release-evidence', 'collect', 'worker.collect.transcript');
  const lossDraft = workspaceIntent(
    'release-transcript-loss',
    'inspect-cleanup',
    'worker.collect.transcript.loss'
  );
  const loss = {
    ...lossDraft,
    inspectedStep: { execution: evidence.execution.ref, stepId: evidence.stepId },
    span: {
      ...lossDraft.span,
      links: [
        {
          traceId: evidence.span.traceId,
          spanId: evidence.span.spanId,
          flags: evidence.span.flags,
          attributes: [],
          droppedAttributesCount: 0,
        },
      ],
    },
  };
  const session = storage.recoveryLease(retained.lease).session;
  const cleanupDraft = workspaceIntent(
    'physical-inspection',
    'inspect-cleanup',
    'worker.inspect-cleanup'
  );
  const cleanup = {
    ...cleanupDraft,
    control: {
      ...cleanupDraft.control,
      inputRefs: [turnId, pkg.snapshotId],
      target: { ...cleanupDraft.control.target!, backendKind: session.backendKind },
    },
    carriage: { ...cleanupDraft.carriage, bindingRef },
  };
  const collection = workspaceIntent('release-capture', 'collect', 'worker.collect.capture');
  const consumeDraft = workspaceIntent('release-consume', 'consume-receipt', 'turn.start');
  const consume = {
    ...consumeDraft,
    control: { ...consumeDraft.control, inputRefs: [consumeKey.resultFingerprint] },
    carriage: {
      operation: 'turn.start',
      bindingRef: consumeKey.harnessBindingRef,
      requestId: consumeKey.operationId,
      sequence: consumeKey.sequence,
    },
  };
  for (const intent of [
    materialize,
    terminal,
    release,
    ...(failedExport ? [] : [output]),
    evidence,
    ...(failedExport ? [] : [collection]),
    consume,
    ...(hasLossInspection ? [loss] : []),
    ...(fence ? [cleanup] : []),
  ])
    storage.recordWorkspaceIntent(intent);
  for (const intent of [
    materialize,
    ...(failedExport ? [] : [output]),
    ...(failedExport ? [] : [evidence]),
    ...(hasLossInspection ? [loss] : []),
    ...(failedExport ? [] : [collection]),
    consume,
    ...(fence ? [cleanup] : []),
    terminal,
    ...(fence ? [release] : []),
  ]) {
    const root = readExecutionJournalRoot(workspace, intent.execution.ref);
    storage.settleWorkspaceStep({
      ref: { execution: root.ref, stepId: intent.stepId },
      expectedExecutionRevision: root.revision,
      state: intent === evidence ? 'unknown' : 'completed',
      outputRefs:
        intent === release || intent === loss
          ? fence
            ? [fenceRef]
            : []
          : intent === consume
            ? [consumeKey.resultFingerprint]
            : intent === cleanup
              ? [session.backendSessionId]
              : [],
      span: {
        ...intent.span,
        endTimeUnixNano: intent.span.startTimeUnixNano,
        status: {
          code: intent === evidence ? 'ERROR' : 'OK',
        },
      },
      nextPhase:
        intent === release && closeWorkspace
          ? 'closed'
          : intent === release || intent === terminal
            ? 'closing'
            : 'open',
      terminalCause: 'completed',
      exclusionRefs: intent === release && closeWorkspace ? [] : root.exclusionRefs,
    });
  }
  if (failedExport) {
    // The production export failure owner records unknown; release remains pending with no fence.
    await endWorkerTurnJournalStep(store, workspace, evidence, 'unknown');
  }
  storage.recordHarnessConsumption(
    consumeKey,
    canonicalJsonText({
      workspaceId,
      turnId,
      executionId: release.execution.ref.executionId,
      stepId: consume.stepId,
    }),
    physicalAt
  );
  acceptSchedulerExecutionObservation(coreDb, {
    ...grant,
    disposition: 'accepted',
    execution: 'terminal',
    outcomeRef: `turn:${turnId}:${options.acceptedFinal ? 'completed' : 'failed'}`,
    fenceRef: fence ? fenceRef : null,
  });
  markSchedulerExecutionAttemptClosing(coreDb, {
    attemptId: attempt.attemptId,
    cause: 'restart-native-recovery',
    now: () => physicalAt,
  });
  const lease = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!.lease;
  if (fence) {
    // The Workspace inspection is the external cleanup observation; the admitted Native writer rebuilds its receipt.
    const classify = async (
      decision:
        | {
            kind: 'transition';
            toState: 'cleanup-pending' | 'physical-cleaned';
            cleanupResult?: Extract<
              NanoHostRecoveryMutation,
              { kind: 'transition' }
            >['cleanupResult'];
          }
        | { kind: 'finish-cleanup' }
    ) => {
      const current = storage.recoveryLease(lease);
      const result = await nanoHostStorage.value.owner.classifyRecovery({
        ...decision,
        ...(decision.kind === 'transition' ? { target } : {}),
        lease,
        expectedSession: current.session,
        expectedRecovery: current.proof,
        observedAt: physicalAt,
      });
      expect(result.state).toBe('ready');
    };
    await classify({ kind: 'transition', toState: 'cleanup-pending' });
    const cleanupProof = {
      kind: 'workspace-cleaned' as const,
      step: { execution: cleanup.execution.ref, stepId: cleanup.stepId },
      invocationId: cleanup.control.invocationId,
    };
    expect(storage.cleanupInspection(workspaceId, cleanupProof, session)).toBe(true);
    await classify({
      kind: 'transition',
      toState: 'physical-cleaned',
      cleanupResult: cleanupProof,
    });
    await classify({ kind: 'finish-cleanup' });
  }
  if (transcript === 'unknown-unproven' || options.omitOutputWriter) {
    // These are explicit at-rest proof losses after valid owner publication, not runtime collection failure branches.
    const lost = options.omitOutputWriter ? output : loss;
    expect(readExecutionJournalRoot(workspace, lost.execution.ref).phase).toBe('closed');
    expect(
      readExecutionJournalEndedStep(workspace, {
        execution: lost.execution.ref,
        stepId: lost.stepId,
      }).state
    ).toBe('completed');
    const removed = storage.removeWorkspaceStep({
      execution: lost.execution.ref,
      stepId: lost.stepId,
    });
    expect(removed.beforeCount).toBe(1);
    expect(removed.deletedCount).toBe(1);
  }
  if (options.mismatchedTargetProof) {
    await storage.mismatchCleanupGeneration(attempt.attemptId);
  }
  const root = readExecutionJournalRoot(coreDb, grant.execution);
  const workspaceExecutionId = release.execution.ref.executionId;
  const evidenceRef = { execution: release.execution.ref, stepId: evidence.stepId };
  const evidenceInvocation = readExecutionJournalInvocation(workspace, evidenceRef);
  const evidenceHandoffRef = `workspace-step/v1:${workspaceId}:${workspaceExecutionId}:${evidence.stepId}`;
  expect(evidenceInvocation.carriage.operation).toBe('worker.collect.transcript');
  const omittedScopeRef = `session:${launchId}`;
  const remainingScopeRefs = [omittedScopeRef, VOLUME_SCOPE] as const;
  const request = {
    attemptId: attempt.attemptId,
    expectedRevision: root.revision,
    scopes: root.exclusionRefs
      .filter((scopeRef) => scopeRef !== VOLUME_SCOPE && scopeRef !== omittedScopeRef)
      .map((scopeRef) => ({
        scopeRef,
        missingHandoffRefs: [evidenceHandoffRef],
      })),
  } as const;
  /** Reads only the execution selected by the original transcript occurrence, never a fixture-wide total. */
  async function readOriginalHistory() {
    const reader = createExecutionStepJournalReader(workspace, evidenceRef.execution.owner);
    const ended = await reader.readEndedSteps(evidenceRef.execution);
    const refs = [
      ...ended.map((step) => step.ref),
      ...readExecutionJournalRoot(workspace, evidenceRef.execution).openSteps,
    ];
    const occurrences = refs.map((ref) => readExecutionJournalInvocation(workspace, ref));
    const count = (operation: string, state?: 'completed' | 'unknown' | 'intent') =>
      occurrences.filter(
        (step) => step.carriage.operation === operation && (!state || step.state === state)
      ).length;
    return {
      transcript: count('worker.collect.transcript'),
      unknownTranscript: count('worker.collect.transcript', 'unknown'),
      completedTranscript: count('worker.collect.transcript', 'completed'),
      loss: count('worker.collect.transcript.loss'),
      completedLoss: count('worker.collect.transcript.loss', 'completed'),
      capture: count('worker.collect.capture'),
      completedCapture: count('worker.collect.capture', 'completed'),
      publication: count('worker.collect.publication'),
      completedPublication: count('worker.collect.publication', 'completed'),
      release: count('worker.release'),
      completedRelease: count('worker.release', 'completed'),
      pendingRelease: count('worker.release', 'intent'),
    };
  }
  // Core's governed-loss verifier requires these original handoffs; collection order is owned by finishLaunchedTurn.
  const releasedHistory = {
    transcript: 1,
    unknownTranscript: 1,
    completedTranscript: 0,
    loss: 1,
    completedLoss: 1,
    capture: 1,
    completedCapture: 1,
    publication: 1,
    completedPublication: 1,
    release: 1,
    completedRelease: 1,
    pendingRelease: 0,
  };
  const expectedHistory = failedExport
    ? {
        ...releasedHistory,
        loss: 0,
        completedLoss: 0,
        capture: 0,
        completedCapture: 0,
        publication: 0,
        completedPublication: 0,
        completedRelease: 0,
        pendingRelease: 1,
      }
    : !fence
      ? { ...releasedHistory, completedRelease: 0, pendingRelease: 1 }
      : options.omitOutputWriter
        ? { ...releasedHistory, publication: 0, completedPublication: 0 }
        : transcript === 'unknown-unproven'
          ? { ...releasedHistory, loss: 0, completedLoss: 0 }
          : releasedHistory;
  expect(await readOriginalHistory()).toEqual(expectedHistory);
  if (options.ownerUnavailable) await shutdownControlStoreWorkerClient();
  let app = createApp({
    mode: 'server',
    coreDb,
    dataRoot,
    store,
    nanoHostStorage: options.ownerUnavailable
      ? { state: 'unavailable', owner: 'nanohost', reason: 'missing' }
      : nanoHostStorage,
    auth,
  });
  const adminToken = createOpenKitAccessTokenRecord(coreDb, {
    ownerUserId: adminUserId,
    scope: 'server-admin',
    workspaceIds: [],
    expiresAt: '2099-01-01T00:00:00.000Z',
  });
  const fixture = {
    store,
    adminToken,
    administrator,
    signUp,
    successorTurnId,
    prestate: {
      attemptId: attempt.attemptId,
      workspaceId,
      serverExecutionId: grant.execution.executionId,
      evidenceStepId: evidence.stepId,
      evidenceHandoffRef,
      expectedRevision: root.revision,
      coveredScopeRefs: request.scopes.map((scope) => scope.scopeRef),
      originalScopeRefs: root.exclusionRefs,
      remainingScopeRefs,
      request,
    } satisfies AttemptPrestate,
    authorizeWorkspace(actor: Parameters<typeof authorizeWorkspace>[1]) {
      return authorizeWorkspace(coreDb, actor, workspaceId, {
        policyOperation: 'deployment.recover',
        mutating: true,
      });
    },
    currentAdministrator(actor: Parameters<typeof isCurrentDeploymentAdministrator>[1]) {
      return isCurrentDeploymentAdministrator(coreDb, actor);
    },
    revokeAdministrator() {
      revokeOpenKitAccessTokenRecord(coreDb, adminToken.tokenId);
    },
    issueAdministrator(ownerUserId: string) {
      return createOpenKitAccessTokenRecord(coreDb, {
        ownerUserId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2099-01-01T00:00:00.000Z',
      });
    },
    executionRoot(ref = grant.execution) {
      return readExecutionJournalRoot(coreDb, ref);
    },
    attemptRecord() {
      return requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
    },
    removeNativeTerminalEvent() {
      return storage.removeNativeTerminalEvent(turnId);
    },
    closeRecovery() {
      const owner = nanoHostStorage.value.owner;
      const lease = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!.lease;
      const read = owner.read((sqlite) => readNanoHostRecoveryLease(sqlite, lease));
      if (read.state !== 'ready')
        throw new Error('Recovery close fixture has no Native observation.');
      return owner.closeRecovery({
        lease,
        ...read.value,
        cause: 'recovery-close-probe',
        observedAt: lease.grant.deadline,
        finalHash: hashNanoHostFinalDecision({ state: 'absent' }),
      });
    },
    coreInvocation(ref: Parameters<typeof readExecutionJournalInvocation>[1]) {
      return readExecutionJournalInvocation(coreDb, ref);
    },
    recordWorkspaceOwner(ownerWorkspaceId: string, ownerUserId: string) {
      recordWorkspaceOwnerMembership({ coreDb, workspaceId: ownerWorkspaceId, ownerUserId });
    },
    createMemberAuthorities(userIds: readonly { userId: string; email: string }[]): void {
      const { authorization, memberships, transfer } = storage.memberAuthorities(
        workspaceId,
        adminUserId,
        adminToken.tokenId,
        userIds
      );
      expect(authorization.effect).toBe('allow');
      for (const { invitation, acceptance } of memberships) {
        expect(invitation.kind).toBe('created');
        if (invitation.kind !== 'created')
          throw new Error('Invitation owner did not admit the member.');
        expect(acceptance.kind).toBe('accepted');
      }
      expect(transfer.kind).toBe('transferred');
    },
    auditEvents() {
      return listServerAuditEvents(coreDb).filter(
        (event) => event.action === 'scheduler.scoped-abandonment'
      );
    },
    async releaseReceiptCount() {
      const reader = createExecutionStepJournalReader(coreDb, grant.execution.owner);
      const refs = [
        ...(await reader.readEndedSteps(grant.execution)).map((step) => step.ref),
        ...readExecutionJournalRoot(coreDb, grant.execution).openSteps,
      ];
      return refs.filter(
        (ref) =>
          ref.stepId === 'worker-terminal-release' ||
          ref.stepId.startsWith('worker-terminal-release:')
      ).length;
    },
    async receiptStep(ref: Parameters<typeof readExecutionJournalEndedStep>[1]) {
      const reader = createExecutionStepJournalReader(coreDb, ref.execution.owner);
      const refs = [
        ...(await reader.readEndedSteps(ref.execution)).map((step) => step.ref),
        ...readExecutionJournalRoot(coreDb, ref.execution).openSteps,
      ];
      return refs.find((step) => step.stepId === ref.stepId);
    },
    exclusions() {
      return readExecutionJournalRoot(coreDb, grant.execution).exclusionRefs;
    },
    /** Runs the existing Core decision against these exact owners, then rolls the probe back. */
    async ownerDecision(commit = false, selection: AttemptPrestate['request'] = request) {
      expect(await readOriginalHistory()).toEqual(expectedHistory);
      const descriptor = (intent: ExecutionJournalIntent) => {
        const ref = { execution: intent.execution.ref, stepId: intent.stepId };
        return nanoHostTerminalReleaseWorkspaceStep(
          readExecutionJournalEndedStep(workspace, ref),
          readExecutionJournalInvocation(workspace, ref).carriage
        );
      };
      try {
        const coverage = selection.scopes.map(({ scopeRef }) => scopeRef);
        // A forged proof can point at a real unrelated step; it cannot replace the absent output writer.
        const outputSource = failedExport || options.omitOutputWriter ? materialize : output;
        const collectionSource = failedExport ? materialize : collection;
        // Authentic unrelated steps cannot manufacture the missing collection or pending release proofs.
        const releaseSource = fence ? release : terminal;
        const command: NanoHostRecoveryReleaseInput = {
          attemptId: attempt.attemptId,
          target: {
            targetId: target.targetId,
            identityId: target.identityId,
            deploymentId: target.deploymentId,
            connectionGeneration: target.connectionGeneration,
            physicalEpoch: target.physicalEpoch,
          },
          fenceRef,
          coveredScopeRefs: coverage,
          workspaceExecutionId,
          grant,
          expectedRevision: root.revision,
          firstCause: lease.attempt.terminalCause!,
          acceptedWorkspace: {
            attemptId: attempt.attemptId,
            target: {
              targetId: target.targetId,
              identityId: target.identityId,
              deploymentId: target.deploymentId,
              connectionGeneration: target.connectionGeneration,
              physicalEpoch: target.physicalEpoch,
            },
            fenceRef,
            coveredScopeRefs: coverage,
            workspaceExecutionId,
            workspaceSteps: {
              terminal: descriptor(terminal),
              output: descriptor(outputSource),
              evidence: descriptor(evidence),
              collection: descriptor(collectionSource),
              consume: descriptor(consume),
              release: descriptor(releaseSource),
            },
          },
          abandonment: {
            actor: { kind: 'session', userId: adminUserId, adminTokenId: adminToken.tokenId },
            missing: selection.scopes.flatMap(({ scopeRef, missingHandoffRefs }) =>
              missingHandoffRefs.includes(evidenceHandoffRef)
                ? [{ kind: 'evidence' as const, scopeRef }]
                : []
            ),
            ...(proveTranscriptLoss ? { transcriptLoss: descriptor(loss) } : {}),
            residual: { remoteCleanup: 'pending', cost: 'unknown' },
          },
          proof: {
            outcomeRef: `turn:${turnId}:${options.acceptedFinal ? 'completed' : 'failed'}`,
            inputDisposition: { kind: 'consumed', digest: consumeKey.resultFingerprint },
            cleanupDigest: sha256CanonicalJson([target, fenceRef]),
            drainAndRevocationDigest: sha256CanonicalJson([grant.operationId, 'drained']),
            handoffs: [
              ['terminal-publication', terminal],
              ['output', outputSource],
              ['outside-workspace-collection', collectionSource],
            ].map(([kind, step]) => {
              const occurrence = descriptor(step as ExecutionJournalIntent);
              return {
                kind: kind as 'terminal-publication' | 'output' | 'outside-workspace-collection',
                owner: { kind: 'workspace' as const, workspaceId },
                ref: `workspace-step/v1:${workspaceId}:${workspaceExecutionId}:${occurrence.stepId}`,
                digest: occurrence.digest,
              };
            }),
          },
        };
        return storage.ownerDecision(workspaceId, command, commit);
      } finally {
        expect(await readOriginalHistory()).toEqual(expectedHistory);
      }
    },
    /** Reads the original failed-export hold without replacing its missing release receipt. */
    async failedExportPrestate() {
      const current = requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
      const history = await readOriginalHistory();
      return {
        transcript: readExecutionJournalEndedStep(workspace, evidenceRef).state,
        workspacePhase: readExecutionJournalRoot(workspace, release.execution.ref).phase,
        release: readExecutionJournalInvocation(workspace, {
          execution: release.execution.ref,
          stepId: release.stepId,
        }).state,
        attemptPhase: current.phase,
        fenceRef: current.fenceRef,
        capture: history.capture,
        publication: history.publication,
      };
    },
    workspaceHandoffRef(stepId: string) {
      return `workspace-step/v1:${workspaceId}:${workspaceExecutionId}:${stepId}`;
    },
    workspaceStepState(stepId: string) {
      return readExecutionJournalEndedStep(workspace, {
        execution: release.execution.ref,
        stepId,
      }).state;
    },
    placeSuccessor() {
      return createSchedulerExecutionAttempt(coreDb, {
        entry: successorEntry,
        preparationInput: {},
      });
    },
    placeConflictSuccessor() {
      return createSchedulerExecutionAttempt(coreDb, {
        entry: conflictEntry,
        preparationInput: {},
      });
    },
    enqueueOtherThreadInSameWorkspace(label: string) {
      const otherThreadId = testEntityId('th', `kl-ws-other-thread-${label}`);
      const otherTurnId = testEntityId('tu', `kl-ws-other-turn-${label}`);
      const entry = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue-other-thread-${label}-${randomUUID()}`,
        workspaceId,
        threadId: otherThreadId,
        turnId: otherTurnId,
        inputRef: schedulerFixtureInput(workspaceId, otherTurnId, 'Different Thread in A.'),
        triggerActor: actor,
        requestedAgentId: pkg.agent.agentId,
      });
      return () => createSchedulerExecutionAttempt(coreDb, { entry, preparationInput: {} });
    },
    async enqueueAndClaimDisjointWorkspace() {
      const disjoint = await store.createWorkspace('Disjoint Workspace B');
      recordWorkspaceOwnerMembership({
        coreDb,
        workspaceId: disjoint.id,
        ownerUserId: adminUserId,
      });
      const disjointThreadId = testEntityId('th', `kl-ws-disjoint-thread-${disjoint.id}`);
      const disjointTurnId = testEntityId('tu', `kl-ws-disjoint-turn-${disjoint.id}`);
      const entry = createSchedulerAdmissionEntry(coreDb, {
        backendId: 'nanohost',
        queueEntryId: `queue-disjoint-${randomUUID()}`,
        workspaceId: disjoint.id,
        threadId: disjointThreadId,
        turnId: disjointTurnId,
        inputRef: schedulerFixtureInput(disjoint.id, disjointTurnId, 'Disjoint Workspace B Turn.'),
        triggerActor: actor,
        requestedAgentId: pkg.agent.agentId,
      });
      return {
        disjointWorkspaceId: disjoint.id,
        claim: () => createSchedulerExecutionAttempt(coreDb, { entry, preparationInput: {} }),
      };
    },
    async post(
      input: unknown,
      init: {
        readonly token?: string;
        readonly cookie?: string;
        readonly requestId?: string | null;
        readonly contentType?: string | null;
      } = {}
    ) {
      expect(await readOriginalHistory()).toEqual(expectedHistory);
      const headers = new Headers();
      if (init.contentType !== null)
        headers.set('content-type', init.contentType ?? 'application/json');
      if (init.token) headers.set('authorization', `Bearer ${init.token}`);
      if (init.cookie) headers.set('cookie', init.cookie);
      if (init.requestId !== null)
        headers.set('x-openkit-request-id', init.requestId ?? `${REQUEST_PREFIX}01`);
      const response = await app.request(PATH, {
        method: 'POST',
        headers,
        body: typeof input === 'string' ? input : JSON.stringify(input),
      });
      expect(await readOriginalHistory()).toEqual(expectedHistory);
      return response;
    },
    async postAdmin(input: unknown = request, requestId = `${REQUEST_PREFIX}01`) {
      return fixture.post(input, { cookie: administrator.cookie, requestId });
    },
    async reopen() {
      coreDb = await storage.reopen();
      const reopenedNanoHost = await reopenAdmittedTestNanoHost(coreDb);
      app = createApp({
        mode: 'server',
        coreDb,
        dataRoot,
        store,
        nanoHostStorage: reopenedNanoHost,
        auth: createBetterAuth(coreDb, { env: { BETTER_AUTH_URL: 'http://localhost:3000' } }),
      });
    },
    injectCloseFailure() {
      return storage.injectCloseFailure();
    },
    interruptionObserved() {
      return gate !== undefined && Atomics.load(new Int32Array(gate), 3) === 1;
    },
    async sessionIsAuthenticated(user = administrator) {
      const currentAuth = createBetterAuth(coreDb, {
        env: { BETTER_AUTH_URL: 'http://localhost:3000' },
      });
      const session = await currentAuth.api.getSession({
        headers: new Headers({ cookie: user.cookie }),
      });
      return session?.user.id === user.userId;
    },
    async holdWorkerMessageAfterAdmission() {
      if (!gate) throw new Error('Fixture has no worker barrier.');
      const cells = new Int32Array(gate);
      Atomics.store(cells, 2, 1);
      const waitForWriter = async () => {
        for (let elapsed = 0; Atomics.load(cells, 1) === 0; elapsed += 5) {
          if (elapsed > 5_000)
            throw new Error('The admitted Core writer did not reach the barrier.');
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      };
      const releaseWriter = () => {
        Atomics.store(cells, 0, 1);
        Atomics.notify(cells, 0);
        Atomics.store(cells, 2, 0);
      };
      return {
        async witnessAndRelease() {
          await waitForWriter();
          releaseWriter();
        },
        async revokeAdministratorAndRelease() {
          await waitForWriter();
          revokeOpenKitAccessTokenRecord(coreDb, adminToken.tokenId);
          releaseWriter();
        },
      };
    },
    async dispose() {
      workerMessageGate.gate = undefined;
      await storage.close();
      rmSync(dataRoot, { recursive: true, force: true });
    },
  };
  onTestFinished(async () => {
    await fixture.dispose();
  });
  return fixture;
}

/** Requires the public typed refusal rather than accepting any non-success response. */
async function expectRefusal(response: Response, status: number, code: string) {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(await response.json()).toMatchObject({ code });
}

/** Checks the existing Audit's canonical summary, not an invented evidence projection. */
function expectAuditDecision(
  audit: ReturnType<typeof listServerAuditEvents>[number] | undefined,
  prestate: AttemptPrestate
) {
  expect(audit).toMatchObject({
    action: 'scheduler.scoped-abandonment',
    resource: prestate.serverExecutionId,
    resourceRevision: prestate.expectedRevision,
  });
  expect(JSON.parse(audit!.summary)).toMatchObject({
    attemptId: prestate.attemptId,
    released: prestate.coveredScopeRefs,
    remaining: prestate.remainingScopeRefs,
    residual: { remoteCleanup: 'pending', cost: 'unknown' },
  });
}

describe('administration.attempt-abandon public route', () => {
  it('control: the existing scoped-abandonment owner releases the selected subset and preserves the Volume writer', async () => {
    const f = await attemptAbandonmentFixture();
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    const removeFailure = f.injectCloseFailure();
    try {
      await expect(f.ownerDecision(true)).rejects.toThrow('injected abandonment interruption');
    } finally {
      removeFailure();
    }
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect((await f.ownerDecision(true)).state).toBe('settled');
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    expectAuditDecision(f.auditEvents()[0], f.prestate);
    await f.reopen();
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(f.placeSuccessor().turnId).toBe(f.successorTurnId);
    expect(
      f.authorizeWorkspace({
        kind: 'session',
        userId: f.administrator.userId,
        adminTokenId: f.adminToken.tokenId,
      })
    ).not.toBeNull();
    f.revokeAdministrator();
    expect(await f.sessionIsAuthenticated()).toBe(true);
    expect(f.authorizeWorkspace({ kind: 'session', userId: f.administrator.userId })).toBeNull();
    await expect(f.ownerDecision()).rejects.toThrow(
      'Current deployment administrator authority is required.'
    );
  });
  it('releases only the explicitly selected fenced scopes and preserves the original proof history', async () => {
    const f = await attemptAbandonmentFixture();
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
    expect((await f.ownerDecision()).state).toBe('settled');
    const foreign = {
      ...f.prestate.request,
      scopes: [
        ...f.prestate.request.scopes,
        {
          scopeRef: `workspace:${testEntityId('ws', 'attempt-abandon-foreign')}`,
          missingHandoffRefs: [f.prestate.evidenceHandoffRef],
        },
      ],
    };
    expect((await f.ownerDecision(false, foreign)).state).toBe('conflict');
    const missingWaivers = {
      ...f.prestate.request,
      scopes: f.prestate.request.scopes.map((scope) => ({ ...scope, missingHandoffRefs: [] })),
    };
    expect((await f.ownerDecision(false, missingWaivers)).state).toBe('unknown');
    const foreignResponse = await f.postAdmin(foreign, `${REQUEST_PREFIX}02`);
    await expectRefusal(foreignResponse, 409, 'recovery_required');
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    await expectRefusal(
      await f.postAdmin(missingWaivers, `${REQUEST_PREFIX}03`),
      409,
      'recovery_required'
    );
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);

    const response = await f.postAdmin();
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      receipt: {
        execution: {
          owner: { kind: 'server' },
        },
      },
      remainingScopeRefs: f.prestate.remainingScopeRefs,
    });
    expect(body.receipt.stepId).toMatch(/^worker-terminal-release:/);
    expect(body).not.toHaveProperty('proof');
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
    expect(f.workspaceStepState(f.prestate.evidenceStepId)).toBe('unknown');
    expect(f.workspaceStepState('release-transcript-loss')).toBe('completed');
    expect(f.workspaceStepState('release-output')).toBe('completed');
    expect(f.workspaceStepState('release-capture')).toBe('completed');
    expect(f.workspaceStepState('release-consume')).toBe('completed');
    await f.reopen();
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(f.placeSuccessor().turnId).toBe(f.successorTurnId);
    const receiptStep = await f.receiptStep({
      execution: body.receipt.execution,
      stepId: body.receipt.stepId,
    });
    expect(receiptStep).toBeDefined();
    const invocation = f.coreInvocation({
      execution: body.receipt.execution,
      stepId: body.receipt.stepId,
    });
    const [audit] = f.auditEvents();
    expect(invocation.control.outputRefs).toContain(audit!.id);
    expect(invocation.control.outputRefs).toContain(commandInputHash(audit!));
    expectAuditDecision(audit, f.prestate);
  });

  it('refuses the whole request when an unwaived foreign ref accompanies a valid subset', async () => {
    const f = await attemptAbandonmentFixture();
    const foreignWorkspace = await f.store.createWorkspace('Outside the original exclusion');
    const foreignRef = `workspace:${foreignWorkspace.id}`;
    expect(f.prestate.originalScopeRefs).not.toContain(foreignRef);
    expect((await f.ownerDecision()).state).toBe('settled');
    const selection = {
      ...f.prestate.request,
      scopes: [...f.prestate.request.scopes, { scopeRef: foreignRef, missingHandoffRefs: [] }],
    };
    // Complete ownership, not an extra waiver, is the only changed owner predicate.
    expect((await f.ownerDecision(false, selection)).state).toBe('conflict');
    const auditBefore = f.auditEvents().length;
    const releaseBefore = await f.releaseReceiptCount();
    expect(auditBefore).toBe(0);
    expect(releaseBefore).toBe(0);
    const response = await f.postAdmin(selection);
    const body = await response.json();
    expect({
      status: response.status,
      code: body.code,
      auditDelta: f.auditEvents().length - auditBefore,
      releaseDelta: (await f.releaseReceiptCount()) - releaseBefore,
      exclusions: f.exclusions(),
    }).toEqual({
      status: 409,
      code: 'recovery_required',
      auditDelta: 0,
      releaseDelta: 0,
      exclusions: f.prestate.originalScopeRefs,
    });
  });

  it('refuses a selected Volume whose original writer has no release proof', async () => {
    const f = await attemptAbandonmentFixture();
    const selectedVolume = {
      ...f.prestate.request,
      scopes: [
        ...f.prestate.request.scopes,
        { scopeRef: VOLUME_SCOPE, missingHandoffRefs: [f.prestate.evidenceHandoffRef] },
      ],
    };
    expect(f.prestate.originalScopeRefs).toContain(VOLUME_SCOPE);
    expect((await f.ownerDecision(false, selectedVolume)).state).toBe('unknown');
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    await expectRefusal(await f.postAdmin(selectedVolume), 409, 'recovery_required');
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
  });

  it('refuses a selection missing the waiver for only one selected ref', async () => {
    const f = await attemptAbandonmentFixture();
    const missingOneWaiver = {
      ...f.prestate.request,
      scopes: f.prestate.request.scopes.map((scope, index) =>
        index === 0 ? { ...scope, missingHandoffRefs: [] } : scope
      ),
    };
    expect((await f.ownerDecision(false, missingOneWaiver)).state).toBe('unknown');
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
    await expectRefusal(await f.postAdmin(missingOneWaiver), 409, 'recovery_required');
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
  });

  it('refuses malformed input, missing public identity, forged proof, and unauthenticated requests without a write', async () => {
    const f = await attemptAbandonmentFixture();
    const admin = f.adminToken.secret;
    const malformed = [
      {},
      { ...f.prestate.request, scopes: [] },
      {
        ...f.prestate.request,
        scopes: [f.prestate.request.scopes[0], f.prestate.request.scopes[0]],
      },
      { ...f.prestate.request, proof: { handoffs: [] } },
      { ...f.prestate.request, requestId: `${REQUEST_PREFIX}01` },
      {
        ...f.prestate.request,
        scopes: [
          {
            ...f.prestate.request.scopes[0],
            missingHandoffRefs: [f.prestate.evidenceHandoffRef, f.prestate.evidenceHandoffRef],
          },
        ],
      },
    ];
    for (const [index, input] of malformed.entries()) {
      await expectRefusal(
        await f.post(input, { token: admin, requestId: `${REQUEST_PREFIX}1${index}` }),
        400,
        'invalid_request'
      );
    }
    await expectRefusal(
      await f.post(f.prestate.request, { token: admin, requestId: null }),
      400,
      'invalid_request'
    );
    await expectRefusal(
      await f.post(f.prestate.request, { requestId: `${REQUEST_PREFIX}20` }),
      401,
      'core.auth.unauthenticated'
    );
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
  });

  it('rejects authenticated members, Workspace administrators, and a cross-Workspace session denied by Policy', async () => {
    const f = await attemptAbandonmentFixture();
    const userIds = await Promise.all(
      ['member', 'workspace-admin', 'without-policy'].map(async (label) => ({
        label,
        ...(await f.signUp(label)),
      }))
    );
    f.createMemberAuthorities(userIds);
    const otherWorkspace = await f.store.createWorkspace('Other administrator Workspace');
    f.recordWorkspaceOwner(otherWorkspace.id, userIds[2]!.userId);
    for (const user of userIds) {
      expect(await f.sessionIsAuthenticated(user)).toBe(true);
      expect(f.authorizeWorkspace({ kind: 'session', userId: user.userId })).toBeNull();
    }
    for (const [index, user] of userIds.entries()) {
      const response = await f.post(f.prestate.request, {
        cookie: user.cookie,
        requestId: `${REQUEST_PREFIX}3${index}`,
      });
      expect(response.status, await response.clone().text()).toBe(403);
      const body = await response.json();
      expect(JSON.stringify(body)).not.toContain(f.prestate.workspaceId);
      if (user.label === 'without-policy')
        expect(body).toMatchObject({ code: 'workspace_access_denied' });
      else expect(['deployment_admin_required', 'workspace_access_denied']).toContain(body.code);
    }
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
  });

  it('rechecks current administrator authority at the deciding writer after admission', async () => {
    const f = await attemptAbandonmentFixture({ workerBarrier: true });
    await expectRefusal(await f.postAdmin({}, `${REQUEST_PREFIX}b0`), 400, 'invalid_request');
    const barrier = await f.holdWorkerMessageAfterAdmission();
    const pending = f.postAdmin();
    await barrier.revokeAdministratorAndRelease();
    await expectRefusal(await pending, 403, 'deployment_admin_required');
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
  });

  it.each([
    ['failed transcript export', { transcript: 'failed-export' }, 409, 'recovery_required'],
    [
      'unknown transcript without definitive loss',
      { transcript: 'unknown-unproven' },
      409,
      'recovery_required',
    ],
    ['missing the original fence', { fence: false }, 409, 'recovery_required'],
    [
      'mismatched target generation proof',
      { mismatchedTargetProof: true },
      409,
      'recovery_required',
    ],
    ['a missing output writer', { omitOutputWriter: true }, 409, 'recovery_required'],
    [
      'accepted final with a different StopReason',
      { acceptedFinal: 'wrong-stop-reason' },
      409,
      'recovery_required',
    ],
    [
      'unavailable NanoHost owner',
      { ownerUnavailable: true },
      503,
      'operation_storage_unavailable',
    ],
  ] as const)('keeps %s outside release', async (_title, variant, status, code) => {
    const f = await attemptAbandonmentFixture(variant);
    if ('transcript' in variant && variant.transcript === 'failed-export') {
      expect(await f.failedExportPrestate()).toEqual({
        transcript: 'unknown',
        workspacePhase: 'closing',
        release: 'intent',
        attemptPhase: 'closing',
        fenceRef: null,
        capture: 0,
        publication: 0,
      });
    }
    if ('ownerUnavailable' in variant) {
      await expect(f.ownerDecision()).rejects.toThrow('NanoHost fixture read: missing');
    } else {
      expect((await f.ownerDecision()).state).toBe('unknown');
    }
    await expectRefusal(await f.postAdmin(), status, code);
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');
  });

  it('refuses recovery close and abandonment when the accepted final is missing its Native event', async () => {
    const f = await attemptAbandonmentFixture({ acceptedFinal: 'matching' });
    expect((await f.ownerDecision()).state).toBe('settled');
    const before = f.attemptRecord();
    expect(await f.removeNativeTerminalEvent()).toBe(1);
    const posts = vi.spyOn(Worker.prototype, 'postMessage');
    const replies = vi.spyOn(Worker.prototype, 'emit');
    try {
      await expect(f.closeRecovery()).resolves.toEqual({
        state: 'unavailable',
        owner: 'control-kernel',
        reason: 'recovery-required',
      });
      const close = posts.mock.calls
        .map(([message]) => controlWorkerRequest(message))
        .find(
          (message) =>
            message && 'nanoHostRecoveryClose' in message && message.nanoHostRecoveryClose
        );
      expect(close).toBeDefined();
      expect(
        replies.mock.calls.map(([event, frame]) => [event, controlWorkerReply(frame)])
      ).toContainEqual([
        'message',
        expect.objectContaining({
          id: close!.id,
          status: 'error',
          code: 'owner-recovery-required',
          commit: 'not-committed',
        }),
      ]);
    } finally {
      replies.mockRestore();
      posts.mockRestore();
    }
    expect((await f.ownerDecision()).state).toBe('unknown');
    await expectRefusal(await f.postAdmin(), 409, 'recovery_required');
    expect(f.attemptRecord()).toEqual(before);
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
  });

  it('permits definitive transcript loss when the accepted final and original Turn decision agree', async () => {
    const f = await attemptAbandonmentFixture({ acceptedFinal: 'matching' });
    expect((await f.ownerDecision()).state).toBe('settled');
    const response = await f.postAdmin();
    expect(response.status).toBe(200);
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
    expect(f.workspaceStepState(f.prestate.evidenceStepId)).toBe('unknown');
  });

  it('binds the public request identity through replay, conflict, concurrency, and reopen', async () => {
    const f = await attemptAbandonmentFixture();
    // Race the first delivery with the same key. Discard one committed response without reading its body.
    const [lost, committed] = await Promise.all([f.postAdmin(), f.postAdmin()]);
    expect(lost.status).toBe(200);
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    await lost.body?.cancel();
    expect(committed.status, await committed.clone().text()).toBe(200);
    const firstBody = await committed.json();
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);

    const lostResponseReplay = await f.postAdmin();
    expect(lostResponseReplay.status, await lostResponseReplay.clone().text()).toBe(200);
    expect(await lostResponseReplay.json()).toEqual(firstBody);
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);

    for (const changed of [
      { ...f.prestate.request, expectedRevision: f.prestate.expectedRevision + 1 },
      { ...f.prestate.request, scopes: f.prestate.request.scopes.slice(1) },
      {
        ...f.prestate.request,
        scopes: f.prestate.request.scopes.map((scope) => ({
          ...scope,
          missingHandoffRefs: [],
        })),
      },
    ]) {
      await expectRefusal(await f.postAdmin(changed), 409, 'idempotency_key_conflict');
    }
    await expectRefusal(
      await f.postAdmin(f.prestate.request, `${REQUEST_PREFIX}99`),
      409,
      'revision_conflict'
    );

    const other = await f.signUp('other-administrator');
    const otherUser = other.userId;
    const otherToken = f.issueAdministrator(otherUser);
    await expectRefusal(
      await f.post(f.prestate.request, {
        token: otherToken.secret,
        requestId: `${REQUEST_PREFIX}01`,
      }),
      409,
      'idempotency_key_conflict'
    );
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);

    await f.reopen();
    const reordered = {
      ...f.prestate.request,
      scopes: [...f.prestate.request.scopes].reverse(),
    };
    const afterReopen = await f.postAdmin(reordered);
    expect(afterReopen.status, await afterReopen.clone().text()).toBe(200);
    expect(await afterReopen.json()).toEqual(firstBody);
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);

    f.revokeAdministrator();
    // The session is still authenticated; only the separate administrator grant was revoked.
    expect(await f.sessionIsAuthenticated()).toBe(true);
    expect(
      f.currentAdministrator({
        kind: 'session',
        userId: f.administrator.userId,
      })
    ).toBe(false);
    expect(f.authorizeWorkspace({ kind: 'session', userId: f.administrator.userId })).toBeNull();
    const revokedReplay = await f.postAdmin(reordered);
    await expectRefusal(revokedReplay.clone(), 403, 'workspace_access_denied');
    const deniedBody = await revokedReplay.json();
    expect(deniedBody).not.toHaveProperty('receipt');
    expect(deniedBody).not.toHaveProperty('remainingScopeRefs');
    expect(JSON.stringify(deniedBody)).not.toContain(firstBody.receipt.stepId);
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
  });

  it('conflicts on replay when a handoff ref changes without changing any waiver count', async () => {
    const f = await attemptAbandonmentFixture();
    expect((await f.ownerDecision()).state).toBe('settled');
    expect(f.workspaceStepState('release-output')).toBe('completed');
    const changed = {
      ...f.prestate.request,
      scopes: f.prestate.request.scopes.map((scope) => ({
        ...scope,
        missingHandoffRefs: scope.missingHandoffRefs.map(() =>
          f.workspaceHandoffRef('release-output')
        ),
      })),
    };
    expect(changed.scopes.map((scope) => scope.missingHandoffRefs.length)).toEqual(
      f.prestate.request.scopes.map((scope) => scope.missingHandoffRefs.length)
    );
    // A completed output handoff cannot waive the original unknown transcript occurrence.
    expect((await f.ownerDecision(false, changed)).state).toBe('unknown');
    const first = await f.postAdmin();
    expect(first.status).toBe(200);
    const original = await first.json();
    const auditBefore = f.auditEvents().length;
    const releaseBefore = await f.releaseReceiptCount();
    expect(auditBefore).toBe(1);
    expect(releaseBefore).toBe(1);
    const replay = await f.postAdmin(changed);
    const body = await replay.json();
    expect({
      status: replay.status,
      code: body.code,
      hasReceipt: Object.hasOwn(body, 'receipt'),
      oldReceipt: JSON.stringify(body.receipt) === JSON.stringify(original.receipt),
      auditDelta: f.auditEvents().length - auditBefore,
      releaseDelta: (await f.releaseReceiptCount()) - releaseBefore,
      exclusions: f.exclusions(),
    }).toEqual({
      status: 409,
      code: 'idempotency_key_conflict',
      hasReceipt: false,
      oldReceipt: false,
      auditDelta: 0,
      releaseDelta: 0,
      exclusions: f.prestate.remainingScopeRefs,
    });
  });

  it('allows at most one of two different requests racing the same revision', async () => {
    const f = await attemptAbandonmentFixture();
    const [left, right] = await Promise.all([
      f.postAdmin(f.prestate.request, `${REQUEST_PREFIX}a1`),
      f.postAdmin(f.prestate.request, `${REQUEST_PREFIX}a2`),
    ]);
    const statuses = [left.status, right.status].sort();
    expect(statuses).toEqual([200, 409]);
    await expectRefusal(left.status === 409 ? left : right, 409, 'revision_conflict');
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
  });

  it('rolls back Audit and release together after an interruption and recovers the same request', async () => {
    const f = await attemptAbandonmentFixture({ workerBarrier: true });
    await expectRefusal(await f.postAdmin({}, `${REQUEST_PREFIX}b1`), 400, 'invalid_request');
    const beforeRoot = f.executionRoot({
      owner: { kind: 'server' },
      executionId: f.prestate.serverExecutionId,
    });
    const beforeAttempt = f.attemptRecord();
    const removeFailure = f.injectCloseFailure();
    const barrier = await f.holdWorkerMessageAfterAdmission();
    const pending = f.postAdmin();
    await barrier.witnessAndRelease();
    let interrupted: Response;
    try {
      interrupted = await pending;
    } finally {
      removeFailure();
    }
    // The fixed fault witness proves a post-Audit interruption; an early HTTP refusal cannot satisfy it.
    expect(f.interruptionObserved()).toBe(true);
    expect(interrupted!.ok).toBe(false);
    await f.reopen();
    expect(f.auditEvents()).toHaveLength(0);
    expect(await f.releaseReceiptCount()).toBe(0);
    expect(f.executionRoot(beforeRoot.ref)).toEqual(beforeRoot);
    expect(f.attemptRecord()).toEqual(beforeAttempt);
    expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(() => f.placeSuccessor()).toThrow('Execution placement has an unresolved writer.');

    const recovered = await f.postAdmin();
    expect(recovered.status, await recovered.clone().text()).toBe(200);
    expect(f.auditEvents()).toHaveLength(1);
    expect(await f.releaseReceiptCount()).toBe(1);
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
    const body = await recovered.json();
    const invocation = f.coreInvocation({
      execution: body.receipt.execution,
      stepId: body.receipt.stepId,
    });
    const [audit] = f.auditEvents();
    expect(invocation.control.outputRefs).toContain(audit!.id);
    expect(invocation.control.outputRefs).toContain(commandInputHash(audit!));
    expectAuditDecision(audit, f.prestate);
    expect(f.workspaceStepState(f.prestate.evidenceStepId)).toBe('unknown');
    expect(f.workspaceStepState('release-transcript-loss')).toBe('completed');
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(f.placeSuccessor().turnId).toBe(f.successorTurnId);
  });

  it('S4P W3 — enforces KL-WS across repeated Boot, admits disjoint Workspace B when physical capacity is free, and governs waiver, replay and conflict for another Thread in A', async () => {
    // Abandonment alone never proves physical capacity: without physical fence proof, abandonment refuses.
    const unproved = await attemptAbandonmentFixture({ fence: false });
    await expectRefusal(await unproved.postAdmin(), 409, 'recovery_required');
    expect(unproved.auditEvents()).toHaveLength(0);

    const f = await attemptAbandonmentFixture();
    const placeOtherThreadA = f.enqueueOtherThreadInSameWorkspace('before-waiver');

    // Inspect surviving scopes across interruption and repeated Boot; a different Thread in A is refused with placement-held.
    for (let boot = 0; boot < 2; boot++) {
      await f.reopen();
      expect(f.exclusions()).toEqual(f.prestate.originalScopeRefs);
      expect(placeOtherThreadA).toThrow(
        expect.objectContaining({
          message: 'Execution placement has an unresolved writer.',
          reason: 'placement-held',
        })
      );
    }

    // With physical capacity independently proved free, a fully disjoint Workspace B can claim on the same Host.
    const disjointB = await f.enqueueAndClaimDisjointWorkspace();
    const claimedB = disjointB.claim();
    expect(claimedB).toMatchObject({ workspaceId: disjointB.disjointWorkspaceId, phase: 'open' });

    // Foreign handoff ref refuses with no mutation.
    const foreignHandoff = {
      ...f.prestate.request,
      scopes: f.prestate.request.scopes.map((scope) => ({
        ...scope,
        missingHandoffRefs: [
          `workspace-step/v1:${disjointB.disjointWorkspaceId}:${f.prestate.serverExecutionId}:${f.prestate.evidenceStepId}`,
        ],
      })),
    };
    await expectRefusal(
      await f.postAdmin(foreignHandoff, `${REQUEST_PREFIX}c1`),
      409,
      'recovery_required'
    );

    // Stale revision refuses with revision_conflict.
    await expectRefusal(
      await f.postAdmin(
        { ...f.prestate.request, expectedRevision: f.prestate.expectedRevision + 1 },
        `${REQUEST_PREFIX}c2`
      ),
      409,
      'revision_conflict'
    );

    // Lost administrator authority refuses with 403 before mutation.
    f.revokeAdministrator();
    await expectRefusal(
      await f.postAdmin(f.prestate.request, `${REQUEST_PREFIX}c3`),
      403,
      'workspace_access_denied'
    );
    const restoredAdmin = f.issueAdministrator(f.administrator.userId);
    expect(restoredAdmin.tokenId).toBeDefined();
    expect(f.auditEvents()).toHaveLength(0);
    expect(placeOtherThreadA).toThrow('Execution placement has an unresolved writer.');

    // Valid complete selection commits one Audit, immutable decision, and remaining refs while keeping surviving physical exclusions.
    const first = await f.postAdmin(f.prestate.request, `${REQUEST_PREFIX}c4`);
    expect(first.status, await first.clone().text()).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.remainingScopeRefs).toEqual(f.prestate.remainingScopeRefs);
    expect(f.exclusions()).toEqual(f.prestate.remainingScopeRefs);
    expect(f.auditEvents()).toHaveLength(1);
    const decisionBefore = f.coreInvocation({
      execution: firstBody.receipt.execution,
      stepId: firstBody.receipt.stepId,
    });

    // Exact replay returns identical remainder and leaves Audit count and decision unchanged.
    const exactReplay = await f.postAdmin(f.prestate.request, `${REQUEST_PREFIX}c4`);
    expect(exactReplay.status).toBe(200);
    expect(await exactReplay.json()).toEqual(firstBody);
    expect(f.auditEvents()).toHaveLength(1);

    // Changed-key-meaning replay on the same requestId conflicts without changing decision or remaining refs.
    await expectRefusal(
      await f.postAdmin(
        { ...f.prestate.request, scopes: f.prestate.request.scopes.slice(1) },
        `${REQUEST_PREFIX}c4`
      ),
      409,
      'idempotency_key_conflict'
    );
    expect(
      f.coreInvocation({
        execution: firstBody.receipt.execution,
        stepId: firstBody.receipt.stepId,
      })
    ).toEqual(decisionBefore);
    expect(f.auditEvents()).toHaveLength(1);

    // Surviving Volume/session exclusions still refuse conflicting claims, while the different Thread in A now claims cleanly.
    expect(() => f.placeConflictSuccessor()).toThrow(
      'Execution placement has an unresolved writer.'
    );
    expect(placeOtherThreadA()).toMatchObject({
      workspaceId: f.prestate.workspaceId,
      phase: 'open',
    });
  }, 90_000);
});
