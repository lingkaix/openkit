import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { expect, it, vi } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { createOpenKitAccessTokenRecord } from '../auth/access-token-store.js';
import { ensureLocalUser } from '../auth/identity.js';
import { refuseScope } from '../bootstrap/readiness.js';
import {
  acceptSchedulerExecutionObservation,
  markSchedulerExecutionAttemptClosing,
} from '../runtime/execution-attempt-records.js';
import {
  createExecutionStepJournalReader,
  readExecutionJournalRoot,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { submitTestNanoHostWorkerLease } from '../test-support/nanohost-worker-lease.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { createTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createAttemptAbandonmentStorage } from './attempt-abandonment.test-support.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { applyCoreNanoHostAttemptAbandonmentInDb } from './core-journal-native.js';
import { openAdmittedWorkspaceReadDb, serverStoragePath } from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';
import { nativeProductScope } from './workspace-file-records.js';

it('replays the original committed abandonment while the next Host generation is not ready', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'abandonment-reconnect-'));
  const storage = await createAttemptAbandonmentStorage(dataRoot);
  try {
    const coreDb = storage.coreDb;
    const userId = await ensureLocalUser(coreDb);
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: userId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const actor = { kind: 'session' as const, userId, adminTokenId: token.tokenId };
    const store = createTestStore({ dataRoot });
    const workspaceId = (await store.createWorkspace('Reconnect replay')).id;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const native = await openAdmittedTestNanoHost(coreDb);
    const workspace = storage.openWorkspace(workspaceId);
    const pkg = await recordTestAgentEnvironmentPackage(workspace, {
      suffix: 'abandonment_reconnect',
      triggerActor: { kind: 'user', id: userId },
      workspaceInputIds: [],
    });
    const { turnId, threadId, launchId } = pkg.scope;
    const admission = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `reconnect-${randomUUID()}`,
      workspaceId,
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Reconnect replay input.'),
      triggerActor: { kind: 'user', id: userId },
      requestedAgentId: pkg.agent.agentId,
    });
    const targetIdentity = {
      targetId: 'reconnect-target',
      identityId: 'reconnect-host',
      deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    };
    // Both initial admission and reconnect use the real RuntimeTarget owner, not seeded readiness.
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
      kind: 'allocate',
      ...targetIdentity,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value)
      throw new Error('Target allocation failed.');
    const ready = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
      kind: 'ready',
      ...targetIdentity,
      connectionGeneration: allocated.value.connectionGeneration,
      ready: true,
      freshEmpty: true,
      predecessorFenced: true,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      observedAt: new Date().toISOString(),
    });
    if (ready.state !== 'ready' || !ready.value) throw new Error('Target readiness failed.');
    const target = ready.value;
    expect(target.ready).toBe(true);
    const attempt = await submitTestNanoHostWorkerLease(
      coreDb,
      admission,
      `reconnect-binding-${randomUUID()}`,
      {
        launchId,
        packageSnapshotId: pkg.snapshotId,
        workerControlTokenHash: 'a'.repeat(64),
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      { nativePath: serverStoragePath(dataRoot, 'nanohost'), readyTarget: target }
    );
    const { lease } = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!;
    const { grant } = lease;
    const physicalAt = new Date(Date.parse(attempt.createdAt) + 3_000).toISOString();
    const fenceRef = `worker-backend:${attempt.attemptId}:${physicalAt}`;
    const [materialize, terminal, release] = await prepareWorkerTurnJournalIntents(
      workspace,
      pkg,
      attempt,
      { backendKind: 'nanohost', targetId: target.targetId, allocationRef: attempt.bindingRef }
    );
    if (!materialize || !terminal || !release)
      throw new Error('Missing original Workspace intents.');
    const occurrence = (
      stepId: string,
      kind: ExecutionJournalIntent['control']['kind'],
      operation: string
    ): ExecutionJournalIntent => ({
      ...materialize,
      stepId,
      control: { ...materialize.control, kind, invocationId: stepId },
      carriage: { ...materialize.carriage, operation },
      span: { ...materialize.span, spanId: sha256CanonicalJson(stepId).slice(0, 16) },
    });
    const output = occurrence('output', 'collect', 'worker.collect.publication');
    const evidence = occurrence('transcript', 'collect', 'worker.collect.transcript');
    const collection = occurrence('capture', 'collect', 'worker.collect.capture');
    const lossDraft = occurrence('loss', 'inspect-cleanup', 'worker.collect.transcript.loss');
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
    const consumeKey = {
      harnessBindingRef: 'reconnect-harness',
      operationId: 'd'.repeat(64),
      sequence: 1,
      resultFingerprint: 'e'.repeat(64),
    };
    const consumeDraft = occurrence('consume', 'consume-receipt', 'turn.start');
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
    const session = storage.recoveryLease(lease).session;
    const cleanupDraft = occurrence('cleanup', 'inspect-cleanup', 'worker.inspect-cleanup');
    const cleanup = {
      ...cleanupDraft,
      control: {
        ...cleanupDraft.control,
        inputRefs: [turnId, pkg.snapshotId],
        target: { ...cleanupDraft.control.target!, backendKind: session.backendKind },
      },
      carriage: { ...cleanupDraft.carriage, bindingRef: attempt.bindingRef },
    };
    for (const intent of [
      materialize,
      terminal,
      release,
      output,
      evidence,
      collection,
      consume,
      loss,
      cleanup,
    ])
      storage.recordWorkspaceIntent(intent);
    for (const intent of [
      materialize,
      output,
      evidence,
      loss,
      collection,
      consume,
      cleanup,
      terminal,
      release,
    ]) {
      const root = readExecutionJournalRoot(workspace, intent.execution.ref);
      storage.settleWorkspaceStep({
        ref: { execution: root.ref, stepId: intent.stepId },
        expectedExecutionRevision: root.revision,
        state: intent === evidence ? 'unknown' : 'completed',
        outputRefs:
          intent === release || intent === loss
            ? [fenceRef]
            : intent === consume
              ? [consumeKey.resultFingerprint]
              : intent === cleanup
                ? [session.backendSessionId]
                : [],
        span: {
          ...intent.span,
          endTimeUnixNano: intent.span.startTimeUnixNano,
          status: { code: intent === evidence ? 'ERROR' : 'OK' },
        },
        nextPhase: intent === release ? 'closed' : intent === terminal ? 'closing' : 'open',
        terminalCause: 'completed',
        exclusionRefs: intent === release ? [] : root.exclusionRefs,
      });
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
      outcomeRef: `turn:${turnId}:failed`,
      fenceRef,
    });
    markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: attempt.attemptId,
      cause: 'restart-native-recovery',
      now: () => physicalAt,
    });
    const closingLease = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!.lease;
    const cleanupProof = {
      kind: 'workspace-cleaned' as const,
      step: { execution: cleanup.execution.ref, stepId: cleanup.stepId },
      invocationId: cleanup.control.invocationId,
    };
    expect(storage.cleanupInspection(workspaceId, cleanupProof, session)).toBe(true);
    for (const decision of [
      { kind: 'transition' as const, toState: 'cleanup-pending' as const, target },
      {
        kind: 'transition' as const,
        toState: 'physical-cleaned' as const,
        target,
        cleanupResult: cleanupProof,
      },
      { kind: 'finish-cleanup' as const },
    ]) {
      const current = storage.recoveryLease(closingLease);
      expect(
        (
          await native.value.owner.classifyRecovery({
            ...decision,
            lease: closingLease,
            expectedSession: current.session,
            expectedRecovery: current.proof,
            observedAt: physicalAt,
          })
        ).state
      ).toBe('ready');
    }
    const request = {
      actor,
      attemptId: attempt.attemptId,
      requestId: randomUUID(),
      expectedRevision: readExecutionJournalRoot(coreDb, grant.execution).revision,
      scopes: readExecutionJournalRoot(coreDb, grant.execution)
        .exclusionRefs.filter((scopeRef) => scopeRef !== `turn:${turnId}`)
        .map((scopeRef) => ({
          scopeRef,
          missingHandoffRefs: [
            `workspace-step/v1:${workspaceId}:${evidence.execution.ref.executionId}:${evidence.stepId}`,
          ],
        })),
    };
    // Exercise the public Core command with the same admitted peer readers used by its worker adapter.
    const decide = (command = request) => {
      const reader = openAdmittedWorkspaceReadDb(dataRoot, workspaceId);
      try {
        return readAdmittedTestNanoHost(coreDb, (sqlite) =>
          coreDb.sqlite
            .transaction(() =>
              applyCoreNanoHostAttemptAbandonmentInDb(coreDb, command, {
                native: sqlite,
                workspace: reader,
              })
            )
            .immediate()
        );
      } finally {
        reader.sqlite.close();
      }
    };
    const first = decide();
    expect(first.state).toBe('settled');
    const snapshot = async () => ({
      audits: listServerAuditEvents(coreDb).filter(
        (event) => event.action === 'scheduler.scoped-abandonment'
      ),
      releases: (
        await createExecutionStepJournalReader(coreDb, grant.execution.owner).readEndedSteps(
          grant.execution
        )
      ).filter((step) => step.control.kind === 'release'),
      root: readExecutionJournalRoot(coreDb, grant.execution),
    });
    const committed = await snapshot();
    expect(committed.audits).toHaveLength(1);
    expect(committed.releases).toHaveLength(1);
    expect(committed.root.exclusionRefs).toEqual([`turn:${turnId}`]);
    const reconnect = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
      kind: 'allocate',
      ...targetIdentity,
      observedAt: new Date().toISOString(),
    });
    if (reconnect.state !== 'ready' || !reconnect.value)
      throw new Error('Reconnect allocation failed.');
    expect(reconnect.value.connectionGeneration).toBe(target.connectionGeneration + 1);
    expect(reconnect.value.ready).toBe(false);
    // Reconnect on an Online target preserves its physical_epoch with reattach_pending until fenced/ready.
    expect(reconnect.value.physicalEpoch).toBe(target.physicalEpoch);
    expect(decide()).toEqual(first);
    expect(await snapshot()).toEqual(committed);
    expect(decide({ ...request, requestId: randomUUID() })).toEqual({
      state: 'conflict',
      refusal: 'revision_conflict',
    });
    expect(
      decide({
        ...request,
        requestId: randomUUID(),
        expectedRevision: committed.root.revision,
        scopes: [
          {
            scopeRef: `turn:${turnId}`,
            missingHandoffRefs: request.scopes[0]!.missingHandoffRefs,
          },
        ],
      })
    ).toEqual({ state: 'unknown' });
    expect(await snapshot()).toEqual(committed);
  } finally {
    await storage.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}, 30_000);

it('S4P W3 — refuses cold attempt-abandonment Workspace open without a phantom opening when retirement closed Workspace admission', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'abandonment-cold-retired-'));
  const storage = await createAttemptAbandonmentStorage(dataRoot);
  const posts = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    const coreDb = storage.coreDb;
    const userId = await ensureLocalUser(coreDb);
    const token = createOpenKitAccessTokenRecord(coreDb, {
      ownerUserId: userId,
      scope: 'server-admin',
      workspaceIds: [],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const actor = { kind: 'session' as const, userId, adminTokenId: token.tokenId };
    const store = createTestStore({ dataRoot });
    const workspaceId = (await store.createWorkspace('Cold abandonment target')).id;
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const native = await openAdmittedTestNanoHost(coreDb);
    const workspace = storage.openWorkspace(workspaceId);
    const pkg = await recordTestAgentEnvironmentPackage(workspace, {
      suffix: 'abandonment_cold_retired',
      triggerActor: { kind: 'user', id: userId },
      workspaceInputIds: [],
    });
    const { turnId, threadId, launchId } = pkg.scope;
    const admission = createSchedulerAdmissionEntry(coreDb, {
      backendId: 'nanohost',
      queueEntryId: `cold-abandon-${randomUUID()}`,
      workspaceId,
      threadId,
      turnId,
      inputRef: schedulerFixtureInput(workspaceId, turnId, 'Cold abandonment input.'),
      triggerActor: { kind: 'user', id: userId },
      requestedAgentId: pkg.agent.agentId,
    });
    const targetIdentity = {
      targetId: 'cold-abandon-target',
      identityId: 'cold-abandon-host',
      deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    };
    const allocated = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
      kind: 'allocate',
      ...targetIdentity,
      observedAt: new Date().toISOString(),
    });
    if (allocated.state !== 'ready' || !allocated.value)
      throw new Error('Target allocation failed.');
    const ready = await transitionAdmittedNanoHostRuntimeTarget(native.value, {
      kind: 'ready',
      ...targetIdentity,
      connectionGeneration: allocated.value.connectionGeneration,
      ready: true,
      freshEmpty: true,
      predecessorFenced: true,
      physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      observedAt: new Date().toISOString(),
    });
    if (ready.state !== 'ready' || !ready.value) throw new Error('Target readiness failed.');
    const target = ready.value;
    const attempt = await submitTestNanoHostWorkerLease(
      coreDb,
      admission,
      `cold-abandon-binding-${randomUUID()}`,
      {
        launchId,
        packageSnapshotId: pkg.snapshotId,
        workerControlTokenHash: 'a'.repeat(64),
        workerInferenceTokenHash: 'b'.repeat(64),
        workerCapabilityTokenHash: 'c'.repeat(64),
      },
      { nativePath: serverStoragePath(dataRoot, 'nanohost'), readyTarget: target }
    );
    const { lease } = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!;
    const { grant } = lease;
    const physicalAt = new Date(Date.parse(attempt.createdAt) + 3_000).toISOString();
    const fenceRef = `worker-backend:${attempt.attemptId}:${physicalAt}`;
    const [materialize, terminal, release] = await prepareWorkerTurnJournalIntents(
      workspace,
      pkg,
      attempt,
      { backendKind: 'nanohost', targetId: target.targetId, allocationRef: attempt.bindingRef }
    );
    if (!materialize || !terminal || !release)
      throw new Error('Missing original Workspace intents.');
    const occurrence = (
      stepId: string,
      kind: ExecutionJournalIntent['control']['kind'],
      operation: string
    ): ExecutionJournalIntent => ({
      ...materialize,
      stepId,
      control: { ...materialize.control, kind, invocationId: stepId },
      carriage: { ...materialize.carriage, operation },
      span: { ...materialize.span, spanId: sha256CanonicalJson(stepId).slice(0, 16) },
    });
    const output = occurrence('output', 'collect', 'worker.collect.publication');
    const evidence = occurrence('transcript', 'collect', 'worker.collect.transcript');
    const collection = occurrence('capture', 'collect', 'worker.collect.capture');
    const lossDraft = occurrence('loss', 'inspect-cleanup', 'worker.collect.transcript.loss');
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
    const consumeKey = {
      harnessBindingRef: 'cold-abandon-harness',
      operationId: 'd'.repeat(64),
      sequence: 1,
      resultFingerprint: 'e'.repeat(64),
    };
    const consumeDraft = occurrence('consume', 'consume-receipt', 'turn.start');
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
    const session = storage.recoveryLease(lease).session;
    const cleanupDraft = occurrence('cleanup', 'inspect-cleanup', 'worker.inspect-cleanup');
    const cleanup = {
      ...cleanupDraft,
      control: {
        ...cleanupDraft.control,
        inputRefs: [turnId, pkg.snapshotId],
        target: { ...cleanupDraft.control.target!, backendKind: session.backendKind },
      },
      carriage: { ...cleanupDraft.carriage, bindingRef: attempt.bindingRef },
    };
    for (const intent of [
      materialize,
      terminal,
      release,
      output,
      evidence,
      collection,
      consume,
      loss,
      cleanup,
    ])
      storage.recordWorkspaceIntent(intent);
    for (const intent of [
      materialize,
      output,
      evidence,
      loss,
      collection,
      consume,
      cleanup,
      terminal,
      release,
    ]) {
      const root = readExecutionJournalRoot(workspace, intent.execution.ref);
      storage.settleWorkspaceStep({
        ref: { execution: root.ref, stepId: intent.stepId },
        expectedExecutionRevision: root.revision,
        state: intent === evidence ? 'unknown' : 'completed',
        outputRefs:
          intent === release || intent === loss
            ? [fenceRef]
            : intent === consume
              ? [consumeKey.resultFingerprint]
              : intent === cleanup
                ? [session.backendSessionId]
                : [],
        span: {
          ...intent.span,
          endTimeUnixNano: intent.span.startTimeUnixNano,
          status: { code: intent === evidence ? 'ERROR' : 'OK' },
        },
        nextPhase: intent === release ? 'closed' : intent === terminal ? 'closing' : 'open',
        terminalCause: 'completed',
        exclusionRefs: intent === release ? [] : root.exclusionRefs,
      });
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
      outcomeRef: `turn:${turnId}:failed`,
      fenceRef,
    });
    markSchedulerExecutionAttemptClosing(coreDb, {
      attemptId: attempt.attemptId,
      cause: 'restart-native-recovery',
      now: () => physicalAt,
    });
    const closingLease = readRetainedNanoHostSubmission(coreDb, attempt.attemptId)!.lease;
    const cleanupProof = {
      kind: 'workspace-cleaned' as const,
      step: { execution: cleanup.execution.ref, stepId: cleanup.stepId },
      invocationId: cleanup.control.invocationId,
    };
    expect(storage.cleanupInspection(workspaceId, cleanupProof, session)).toBe(true);
    for (const decision of [
      { kind: 'transition' as const, toState: 'cleanup-pending' as const, target },
      {
        kind: 'transition' as const,
        toState: 'physical-cleaned' as const,
        target,
        cleanupResult: cleanupProof,
      },
      { kind: 'finish-cleanup' as const },
    ]) {
      const current = storage.recoveryLease(closingLease);
      expect(
        (
          await native.value.owner.classifyRecovery({
            ...decision,
            lease: closingLease,
            expectedSession: current.session,
            expectedRecovery: current.proof,
            observedAt: physicalAt,
          })
        ).state
      ).toBe('ready');
    }
    if (workspace.sqlite.open) workspace.sqlite.close();
    const client = getControlStoreWorkerClient();
    const workspaceKey = `workspace:${workspaceDbPath(dataRoot, workspaceId)}`;
    await client.close(workspaceKey);
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'database' });
    await client.closeWorkspaceMutations(dataRoot, workspaceId);
    const coreScope = nativeProductScope(dataRoot, { kind: 'server' });
    await client.open({
      database: `core:${coreScope.path}`,
      path: coreScope.path,
      dataRoot,
      create: false,
      initialize: 'core',
      productOwner: coreScope.owner,
      contentMount: coreScope.contentMount,
    });
    const beforeExclusions = readExecutionJournalRoot(coreDb, grant.execution).exclusionRefs;
    posts.mockClear();
    await expect(
      native.value.owner.abandonTerminalScopes({
        actor,
        attemptId: attempt.attemptId,
        requestId: randomUUID(),
        expectedRevision: readExecutionJournalRoot(coreDb, grant.execution).revision,
        scopes: beforeExclusions
          .filter((scopeRef) => scopeRef !== `turn:${turnId}`)
          .map((scopeRef) => ({
            scopeRef,
            missingHandoffRefs: [
              `workspace-step/v1:${workspaceId}:${evidence.execution.ref.executionId}:${evidence.stepId}`,
            ],
          })),
      })
    ).rejects.toThrow();
    const phantomWorkspaceOpens = posts.mock.calls.filter(
      ([frame]) => frame?.operation === 'open' && frame?.database === workspaceKey
    );
    expect(phantomWorkspaceOpens).toHaveLength(0);
    expect(readExecutionJournalRoot(coreDb, grant.execution).exclusionRefs).toEqual(
      beforeExclusions
    );
  } finally {
    posts.mockRestore();
    await shutdownControlStoreWorkerClient();
    await storage.close();
    rmSync(dataRoot, { recursive: true, force: true });
  }
}, 30_000);
