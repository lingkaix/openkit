// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { connect, createServer } from 'node:http2';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { refuseScope } from '../bootstrap/readiness.js';
import { publishCoreJournal } from '../runtime/core-journal-owner.js';
import { hasCoreIdleCleanupConsumption } from '../runtime/core-journal-records.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
  decodeExecutionJournalIntent,
  decodeExecutionJournalInvocation,
  encodeExecutionJournalValue,
  executionJournalProcessWitness,
  hasIdleCleanupExecution,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
  writeExecutionJournalIntent,
} from '../runtime/execution-journal.js';
import { readConsumedIdleDelete } from '../runtime/execution-reconciler.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { commandInputHash } from '../runtime/idempotent-command.js';
import {
  createNanoHostEffectRequest,
  nanoHostSandboxIdFromBackendSessionId,
} from '../runtime/nanohost-effect-identity.js';
import {
  readNanoHostOriginalSandboxBinding,
  readOriginalNanoHostPlacementForAttempt,
} from '../runtime/nanohost-original-placement.js';
import { createNanoHostPlacementRetirementReceipt } from '../runtime/nanohost-placement-retirement.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
} from '../runtime/worker-backend-sessions.js';
import { createAndReserveWorkerStorageAttachment } from '../runtime/worker-storage-bindings.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { readAdmittedTestNanoHostRefusing } from '../test-support/tail-port-a.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { getWorkspaceRegistryLifecycleFact } from '../workspace-sharing.js';
import { createWorkspaceSharingOperationImplementations } from '../workspace-sharing-operations.js';
import { controlStoreFor } from './control-store.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { isControlWorkerRequest } from './control-store-worker-protocol.js';
import { openCoreDb } from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { createNanoHostCoreReads } from './nanohost-core-reads.js';

const retainedOpenProbe = vi.hoisted(() => ({
  current: undefined as { path: string; observation: Int32Array } | undefined,
}));

// Observe the actual SQLite file opened by the deciding worker, without replacing its SQL service.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const probe = retainedOpenProbe.current;
        if (!probe) {
          super(filename, options);
          return;
        }
        const databaseModule = createRequire(import.meta.url).resolve('better-sqlite3');
        super(
          `const { databaseModule, probe, entry } = require('node:worker_threads').workerData;
           const Database = require(databaseModule);
           const close = Database.prototype.close;
           Database.prototype.close = function() {
             if (this.name === probe.path && Atomics.load(probe.observation, 0) === 1) {
               Atomics.store(probe.observation, 2, Number(this.readonly));
               Atomics.store(probe.observation, 3, this.pragma('query_only', { simple: true }));
               Atomics.add(probe.observation, 1, 1);
             }
             return close.call(this);
           };
           import(entry);`,
          { ...options, eval: true, workerData: { databaseModule, probe, entry: String(filename) } }
        );
      }
    },
  };
});

/** Creates the real admitted original claim; only the never-delivered preparation/drain is modeled. */
async function createIdleCleanupFixture(
  bindNativeId = false,
  keepClosing = false,
  probe?: Int32Array
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-core-retire-admission-'));
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  if (probe) {
    retainedOpenProbe.current = {
      path: workspaceDbPath(dataRoot, workspaceId),
      observation: probe,
    };
    onTestFinished(() => {
      retainedOpenProbe.current = undefined;
    });
  }
  const coreDb = openCoreDb(dataRoot);
  onTestFinished(async () => {
    await shutdownControlStoreWorkerClient();
    if (coreDb.sqlite.open) coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  applyMigrations(coreDb);
  const LOCAL_USER_ID = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot });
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
        createPrincipalRef: `sha256:${'b'.repeat(64)}`,
        createDeadline: '2099-01-01T00:00:00.000Z',
        providerGatewayRef: `sha256:${'a'.repeat(64)}`,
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
  /** Reopens the same admitted original using its reserved Volume and Thread slot. */
  const readOriginal = (reader = coreDb) =>
    readAdmittedTestNanoHost(
      reader,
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
  if (bindNativeId) {
    await owner.writeStorageAttachment(
      {
        kind: 'bind-placement-native-id',
        original: readOriginal().placement,
        providerNativeId: 'idle-dispatch-fixture-native-id',
      },
      {
        attemptId,
        verifyBeforePost: () =>
          attempts.requireSchedulerExecutionAttempt(coreDb, attemptId).phase === 'open',
      }
    );
  }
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
  if (!keepClosing)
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
  const sandboxId = nanoHostSandboxIdFromBackendSessionId(identity.backendSessionId);
  const request = createNanoHostEffectRequest(identity, attemptId, 'sandbox.delete', {
    attemptId,
    sandboxId,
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
    sandboxId,
  };
  return {
    coreDb,
    store,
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

it.each(['unchanged', 'withheld', 'substituted'] as const)(
  'checks the retired original file pin at the deciding writer (%s)',
  async (cut) => {
    // Armed, completed opens, readonly, query-only.
    const observation = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
    const { coreDb, store, LOCAL_USER_ID, workspaceId, input, intent, readOriginal } =
      await createIdleCleanupFixture(false, false, observation);
    const { dataRoot } = coreDb;
    const expectedRegistryRevision = getWorkspaceRegistryLifecycleFact(
      coreDb,
      workspaceId
    )!.registryRevision;
    // Model the reported authority failure at this unit seam; the stock test drives quarantine.
    refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'records' });
    const operations = createWorkspaceSharingOperationImplementations({ coreDb, store });
    const actor = { kind: 'local' as const, userId: LOCAL_USER_ID };
    await operations['workspace.retire-quarantined'](
      {
        workspaceId,
        requestId: randomUUID(),
        expectedRegistryRevision,
        confirmation: `retire-quarantined-workspace:${workspaceId}:${expectedRegistryRevision}`,
      },
      { kind: 'public', actor, actorRef: input.package.triggerActor, scope: { kind: 'server' } }
    );
    expect(getWorkspaceRegistryLifecycleFact(coreDb, workspaceId)?.status).toBe('retired');
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspaceId)).toBe(
      true
    );

    const path = workspaceDbPath(dataRoot, workspaceId);
    const original = lstatSync(path);
    const postMessage = Worker.prototype.postMessage;
    const posted = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      message: Parameters<Worker['postMessage']>[0],
      transferList?: Parameters<Worker['postMessage']>[1]
    ) {
      if (message.operation === 'core-journal') {
        // The client already selected and pinned the original. Change only the posted file's path.
        if (cut === 'withheld') renameSync(path, `${path}.retained`);
        if (cut === 'substituted') {
          renameSync(path, `${path}.retained`);
          copyFileSync(`${path}.retained`, path);
        }
      }
      return postMessage.call(this, message, transferList);
    });
    onTestFinished(() => {
      posted.mockRestore();
    });
    const client = getControlStoreWorkerClient();
    const workspaceKey = `workspace:${path}`;
    // Fixture setup opened the writer before quarantine. Close it before arming the reservation probe.
    if (cut === 'unchanged') await client.close(workspaceKey);
    Atomics.store(observation, 0, 1);
    if (cut === 'unchanged') {
      await expect(publishCoreJournal(coreDb, input)).resolves.toEqual(expect.any(String));
      expect(client['openings'].has(workspaceKey)).toBe(false);
      expect(Array.from(observation)).toEqual([1, 1, 1, 1]);
    } else {
      await expect(publishCoreJournal(coreDb, input)).rejects.toThrow(
        'Idle cleanup retired original Workspace file changed.'
      );
      const session = readAdmittedTestNanoHost(coreDb, (sqlite) =>
        getWorkerBackendSession({ sqlite }, input.attemptId)
      );
      expect(session).not.toBeNull();
      expect(hasIdleCleanupExecution(coreDb, session!)).toBe(false);
      expect(Array.from(observation)).toEqual([1, 0, 0, 0]);
      if (cut === 'withheld') {
        expect(existsSync(path)).toBe(false);
        // A retry made with the file already missing cannot even post an idle reservation.
        await expect(publishCoreJournal(coreDb, input)).rejects.toMatchObject({
          code: 'owner-recovery-required',
          commit: 'not-committed',
        });
      } else expect(lstatSync(path).ino).not.toBe(original.ino);
    }
    expect(readOriginal().placement.releaseProofRef).toBeNull();

    const messages = posted.mock.calls
      .map(([message]) => message)
      .filter((message) => message.operation === 'core-journal');
    expect(messages).toHaveLength(1);
    const [message] = messages;
    expect(message.retiredWorkspaceFileIdentity).toBe(`${original.dev}:${original.ino}`);
    expect(message).not.toHaveProperty('workspaceOwnerIdentity');
    expect(isControlWorkerRequest(message)).toBe(true);
    expect(isControlWorkerRequest({ ...message, retiredWorkspaceFileIdentity: path })).toBe(false);
    expect(isControlWorkerRequest({ ...message, workspaceOwnerIdentity: '1:2' })).toBe(false);
    expect(isControlWorkerRequest({ ...message, nanoHostOwnerIdentity: undefined })).toBe(false);
    const otherInput = {
      kind: 'image-abandon',
      ref: { execution: intent.execution.ref, stepId: intent.stepId },
      accepted: true,
    };
    expect(
      isControlWorkerRequest({
        ...message,
        input: otherInput,
        retiredWorkspaceFileIdentity: undefined,
      })
    ).toBe(true);
    expect(isControlWorkerRequest({ ...message, input: otherInput })).toBe(false);
  }
);

it('keeps a cold retired Workspace without a writer during and after registry retirement', async () => {
  const { coreDb, store, LOCAL_USER_ID, workspaceId, input } = await createIdleCleanupFixture();
  const { dataRoot } = coreDb;
  const client = getControlStoreWorkerClient();
  const workspaceKey = `workspace:${workspaceDbPath(dataRoot, workspaceId)}`;
  await client.close(workspaceKey);
  expect(client['openings'].has(workspaceKey)).toBe(false);
  const expectedRegistryRevision = getWorkspaceRegistryLifecycleFact(
    coreDb,
    workspaceId
  )!.registryRevision;
  refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'records' });
  const operations = createWorkspaceSharingOperationImplementations({ coreDb, store });
  const atCommit = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const coreSharing = client.coreSharing.bind(client);
  const paused = vi.spyOn(client, 'coreSharing').mockImplementation(async (...args) => {
    if (args[1].command === 'workspace.retire-quarantined') {
      atCommit.resolve();
      await resume.promise;
    }
    return coreSharing(...args);
  });
  const retirement = operations['workspace.retire-quarantined'](
    {
      workspaceId,
      requestId: randomUUID(),
      expectedRegistryRevision,
      confirmation: `retire-quarantined-workspace:${workspaceId}:${expectedRegistryRevision}`,
    },
    {
      kind: 'public',
      actor: { kind: 'local', userId: LOCAL_USER_ID },
      actorRef: input.package.triggerActor,
      scope: { kind: 'server' },
    }
  );
  try {
    await Promise.race([
      atCommit.promise,
      retirement.then(() => {
        throw new Error('Retirement did not reach the commit cut.');
      }),
    ]);
    expect(client.isWorkspaceMutationClosed(dataRoot, workspaceId)).toBe(true);
    expect(getWorkspaceRegistryLifecycleFact(coreDb, workspaceId)?.status).toBe('active');
    const [reservation] = await Promise.allSettled([publishCoreJournal(coreDb, input)]);
    resume.resolve();
    await retirement;
    expect(getWorkspaceRegistryLifecycleFact(coreDb, workspaceId)?.status).toBe('retired');
    expect(client['openings'].has(workspaceKey)).toBe(false);
    expect(reservation).toMatchObject({
      status: 'rejected',
      reason: { code: 'busy', commit: 'not-committed' },
    });

    // Model only the missing process-local closure after cold boot; Core still owns retirement.
    client.reopenWorkspaceMutations(dataRoot, workspaceId);
    expect(client.isWorkspaceMutationClosed(dataRoot, workspaceId)).toBe(false);
    await expect(publishCoreJournal(coreDb, input)).resolves.toEqual(expect.any(String));
    expect(client['openings'].has(workspaceKey)).toBe(false);
    expect(getWorkspaceRegistryLifecycleFact(coreDb, workspaceId)?.status).toBe('retired');
  } finally {
    resume.resolve();
    await retirement.catch(() => undefined);
    paused.mockRestore();
  }
});

it('admits retirement for a fenced closing attempt but not an unfenced closing attempt', async () => {
  const { coreDb, attemptId, input, readOriginal } = await createIdleCleanupFixture(false, true);
  const readAttempt = () => attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
  expect(readAttempt()).toMatchObject({ phase: 'closing', fenceRef: null });
  await expect(publishCoreJournal(coreDb, input)).rejects.toThrow(
    'Core idle cleanup has no exact closed resident provenance or current Epoch.'
  );
  expect(readOriginal().placement.releaseProofRef).toBeNull();

  // The external preparation was never delivered. Commit its fence before attempt closure.
  const fenceRef = 'fixture-never-delivered-preparation';
  expect(
    attempts.acceptSchedulerExecutionObservation(coreDb, {
      ...attempts.schedulerExecutionCorrelation(readAttempt()),
      disposition: 'not_accepted',
      execution: 'terminal',
      fenceRef,
      outcomeRef: null,
    })
  ).toMatchObject({ phase: 'closing', fenceRef });
  await expect(publishCoreJournal(coreDb, input)).resolves.toEqual(expect.any(String));
  expect(readAttempt()).toMatchObject({ phase: 'closing', fenceRef });
  expect(readOriginal().placement.releaseProofRef).toBeNull();
});

it('refuses idle cleanup when the original target deployment has conflicting registrations', async () => {
  const { coreDb, target, input } = await createIdleCleanupFixture();
  const journalSize = () =>
    coreDb.sqlite
      .prepare(`SELECT (SELECT count(*) FROM control_executions) AS roots,
        (SELECT count(*) FROM control_execution_steps) AS steps`)
      .get();
  const before = journalSize();
  const peer = testEntityId('host', 'idle-cleanup-deployment-peer');
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    sqlite
      .prepare(`INSERT INTO nanohost_integration_identities (identity_id, deployment_id, status, created_at)
        VALUES (?, ?, 'active', ?)`)
      .run(peer, target.deploymentId, new Date().toISOString());
  });
  await expect(publishCoreJournal(coreDb, input)).rejects.toThrow(
    'Core idle cleanup has no exact original placement.'
  );
  expect(journalSize()).toEqual(before);
  await mutateAdmittedTestNanoHost(coreDb, (sqlite) => {
    sqlite.prepare('DELETE FROM nanohost_integration_identities WHERE identity_id = ?').run(peer);
  });
  await expect(publishCoreJournal(coreDb, input)).resolves.toEqual(expect.any(String));
});

it('admits typed canonical retirement once and returns its first actual ref after reopen', async () => {
  const {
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
  } = await createIdleCleanupFixture();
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
  for (const peerKind of ['unresolved', 'same-resident', 'contradictory-resident'] as const) {
    const peerSuffix = `canonical_retire_${peerKind}_peer`;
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
    const peerAgentSessionId =
      peerKind === 'unresolved' ? testEntityId('as', `as_${peerSuffix}`) : attempt.agentSessionId!;
    recordTestExecutionAttempt(coreDb, {
      entry: peerSuffixEntry,
      attemptId: testEntityId('attempt', `lease_${peerSuffix}`),
      agentSessionId: peerAgentSessionId,
      inputRef: `aepsnap_${testEntityId('tu', `turn_${peerSuffix}`)}_${peerAgentSessionId}`,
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
        backendSessionId: `nh-${(peerKind === 'contradictory-resident' ? 'd' : 'c').repeat(16)}-${(peerKind === 'same-resident' ? '1' : '0').repeat(16)}`,
        stagingDirectoryRef: `canonical-retire-${peerKind}-peer-staging`,
      },
      lineage: { workspaceId: peer.workspaceId, threadId: peer.threadId, turnId: peer.turnId },
      sandboxBindingRef: peer.bindingRef!,
      backendVersion: 'test',
      backendLineage: { kind: 'reference', imageRef: 'registry.example/original-worker' },
    });
    await expect(peerMaterialization).resolves.toMatchObject({ attemptId: peer.attemptId });
    // Neither an exact same-resident peer nor unresolved lineage permits retirement.
    expect(peer.bindingRef).not.toBe(original.sandboxBindingRef);
    const readPeer = () =>
      readAdmittedTestNanoHostRefusing(coreDb, (sqlite) => {
        const owner = { sqlite };
        return readOriginalNanoHostPlacementForAttempt(
          owner,
          getWorkerBackendSession(owner, peer.attemptId)!,
          'retained'
        );
      });
    if (peerKind === 'contradictory-resident') {
      // The same participant survives, but the peer's resident correlation contradicts it.
      // A raw attempt-binding lookup mistakes this conflict for an ordinary unresolved peer.
      expect(readPeer).toThrow('Original NanoHost placement disagrees with its backend lineage.');
      await expect(publishCoreJournal(coreDb, input)).rejects.toThrow(
        'Control database writer operation failed.'
      );
    } else {
      expect(readPeer()).toEqual(peerKind === 'same-resident' ? original : null);
      await expect(publishCoreJournal(coreDb, input)).rejects.toThrow(
        'Core idle cleanup resident is stale or has live work.'
      );
    }
    expect(
      hasIdleCleanupExecution(
        coreDb,
        readAdmittedTestNanoHost(coreDb, (sqlite) =>
          getWorkerBackendSession({ sqlite }, attemptId)
        )!
      )
    ).toBe(false);
    attempts.closeSchedulerExecutionAttemptWithoutEffects(coreDb, {
      attemptId: peer.attemptId,
      noOutstandingEffects: true,
      cause: 'turn-start-failed',
    });
  }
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
    expect(readOriginal(reopened)).toEqual(original);
  } finally {
    reopened.sqlite.close();
  }
});

it('holds an unproved original claim after reading its canonical refusal scope', async () => {
  const f = await createIdleCleanupFixture();
  const owner = currentAdmittedTestNanoHostOwner(f.coreDb)!;
  if (!owner.releaseRefusal) throw new Error('The real release-refusal owner is unavailable.');
  const reads = createNanoHostCoreReads(owner);
  expect(reads.readResident(f.original.sandboxBindingRef)).toMatchObject({
    state: 'ready',
    value: {
      origin: f.original.placement.originHostEpochId,
      drain: 'draining',
      refusalDrained: false,
    },
  });
  const input = {
    kind: 'sandbox-release-refusal' as const,
    sandboxBindingRef: f.original.sandboxBindingRef,
    integrationBindingRef: 'canonical-original-integration',
    target: {
      targetId: f.target.targetId,
      identityId: f.target.identityId,
      deploymentId: f.target.deploymentId,
      connectionGeneration: f.target.connectionGeneration,
      physicalEpoch: f.original.placement.originHostEpochId,
    },
  };
  await expect(owner.releaseRefusal.record(input)).rejects.toMatchObject({
    domain: {
      operation: 'core-journal',
      message: 'Sandbox release refusal cannot order a different retirement.',
    },
  });
  expect(
    f.coreDb.sqlite
      .prepare('SELECT count(*) FROM control_executions WHERE definition_version=?')
      .pluck()
      .get('core-sandbox-release-refusal/v1')
  ).toBe(0);
  expect(f.readOriginal().placement.releaseProofRef).toBeNull();
});

/** Builds a public idle-intent with a distinct request and input digest, as the producer does. */
function idleIntent(
  f: Awaited<ReturnType<typeof createIdleCleanupFixture>>,
  operation: 'bridge.close' | 'sandbox.delete' | 'file.export' | 'workspace.collect',
  body: Record<string, unknown>
): ExecutionJournalIntent {
  const requestId = createNanoHostEffectRequest(f.identity, f.attemptId, operation, body)
    .requestId!;
  const fingerprint = commandInputHash({
    definition: CORE_IDLE_CLEANUP_EXECUTION_DEFINITION,
    requestId,
    operation,
    identity: f.identity,
    attemptId: f.attemptId,
    originPhysicalEpoch: f.input.originPhysicalEpoch,
    sandboxBindingRef: f.input.sandboxBindingRef,
  });
  return {
    ...f.intent,
    execution: {
      ...f.intent.execution,
      ref: { ...f.intent.execution.ref, executionId: `idle-cleanup:${requestId}` },
      workId: requestId,
      fingerprint,
    },
    stepId: `effect:${requestId}`,
    carriage: { ...f.intent.carriage, operation, requestId },
    control: {
      ...f.intent.control,
      kind:
        operation === 'bridge.close'
          ? 'inspect-cleanup'
          : operation === 'sandbox.delete'
            ? 'release'
            : 'collect',
      workId: requestId,
      operationId: requestId,
      invocationId: randomUUID(),
      fingerprint,
      inputRefs: [
        f.identity.packageSnapshotId,
        f.identity.agentSessionId,
        f.attempt.bindingRef!,
        f.input.sandboxBindingRef,
        f.input.originPhysicalEpoch,
        commandInputHash(body),
      ],
    },
  };
}

/** Uses actual Native admission and settlement; the fingerprint models a result, not Host proof. */
async function settleIdleIntent(
  f: Awaited<ReturnType<typeof createIdleCleanupFixture>>,
  intent: ExecutionJournalIntent,
  deliver?: (invocation: ReturnType<typeof decodeExecutionJournalInvocation>) => Promise<string>
) {
  const admitted = decodeExecutionJournalInvocation(
    (await publishCoreJournal(f.coreDb, {
      ...f.input,
      intentJson: encodeExecutionJournalValue(intent),
    }))!
  );
  await publishCoreJournal(f.coreDb, {
    kind: 'idle-settle',
    state: 'completed',
    processWitness: f.input.processWitness,
    intentJson: encodeExecutionJournalValue({
      ...intent,
      control: admitted.control,
      carriage: admitted.carriage,
    }),
    resultFingerprint: deliver
      ? await deliver(admitted)
      : commandInputHash({ testReceiverResult: admitted.ref }),
  });
  const completed = readExecutionJournalInvocation(f.coreDb, admitted.ref);
  const root = readExecutionJournalRoot(f.coreDb, admitted.ref.execution);
  expect(completed.state).toBe('completed');
  expect(hasCoreIdleCleanupConsumption(f.coreDb, completed)).toBe(true);
  expect(root.phase).toBe('closed');
  return { completed, predecessor: { ref: completed.ref, revision: root.revision } };
}

it('admits Delete after a settled bridge and retains its actual predecessor identities on retry', async () => {
  const f = await createIdleCleanupFixture(true);
  const transport = await openAdmittedTestNanoHost(f.coreDb);
  const ready = Promise.withResolvers<object>();
  const server = createServer((request, response) => {
    ready.resolve(readNanoHostPhysicalConnectionContext(request)!);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing idle transport peer.');
  const client = connect(`http://127.0.0.1:${address.port}`);
  const authority = createNanoHostTransportSessionAuthority();
  const dispatch = createNanoHostSessionDispatch({ coreDb: f.coreDb, sessionAuthority: authority });
  onTestFinished(async () => {
    dispatch.close?.();
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  client.request({ ':method': 'POST', ':path': '/' }).end();
  const physical = await ready.promise;
  authority.admit({
    physicalConnection: physical,
    identityId: f.target.identityId,
    connectionGeneration: f.target.connectionGeneration,
  });
  const placement = f.original.placement;
  await dispatch.readiness!(
    physical,
    Buffer.from(
      JSON.stringify({
        physicalEpoch: placement.originHostEpochId,
        providerGatewayRef: placement.providerGatewayRef,
        providerWorkspace: placement.providerWorkspace,
        providerMappingVersion: placement.providerMappingVersion,
        createPrincipalRef: placement.createPrincipalRef,
      })
    ),
    { ...f.target, coreDb: f.coreDb, nativeStorage: transport.value }
  );
  const ordinary = { attemptId: f.attemptId, sandboxId: f.input.sandboxId };
  const deliver = async (operation: 'bridge.close' | 'sandbox.delete') => {
    const request = createNanoHostEffectRequest(
      f.identity,
      f.attemptId,
      operation,
      ordinary,
      placement
    );
    expect(
      createNanoHostEffectRequest(f.identity, f.attemptId, operation, ordinary, {
        ...placement,
        providerAddress: 'test-different-provider-address',
      }).requestId
    ).toBe(request.requestId);
    const pending = dispatch.effect({ ...request, beforeDelivery: () => () => {} });
    void pending.catch(() => undefined);
    await vi.waitFor(async () => {
      expect(await dispatch.poll(physical, operation)).toMatchObject({
        requestId: request.requestId,
        sandboxId: placement.providerAddress,
      });
    });
    const receipt = { sandboxId: placement.providerAddress, state: 'deleted' };
    if (operation === 'sandbox.delete') {
      for (const wrong of [
        { ...receipt, sandboxId: ordinary.sandboxId },
        { ...receipt, state: 'unknown' },
      ]) {
        await expect(
          dispatch.result(physical, operation, { requestId: request.requestId, ...wrong })
        ).rejects.toMatchObject({ status: 409 });
      }
    }
    await dispatch.result(physical, operation, { requestId: request.requestId, ...receipt });
    expect(await pending).toMatchObject(receipt);
    return commandInputHash(receipt);
  };
  const bridge = idleIntent(f, 'bridge.close', ordinary);
  const session = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    getWorkerBackendSession({ sqlite }, f.attemptId)
  )!;
  expect(hasIdleCleanupExecution(f.coreDb, session)).toBe(false);
  const { completed, predecessor } = await settleIdleIntent(f, bridge, () =>
    deliver('bridge.close')
  );
  expect(hasIdleCleanupExecution(f.coreDb, session)).toBe(true);
  const wrong = idleIntent(f, 'sandbox.delete', {
    ...ordinary,
    sandboxId: placement.providerAddress,
  });
  expect(wrong.carriage.requestId).not.toBe(f.intent.carriage.requestId);
  await expect(
    publishCoreJournal(f.coreDb, {
      ...f.input,
      predecessor,
      intentJson: encodeExecutionJournalValue(wrong),
    })
  ).rejects.toThrow('Core idle cleanup intent conflicts with its original scope.');
  const reopened = openCoreDb(f.coreDb.dataRoot);
  try {
    const input = { ...f.input, predecessor };
    const first = await publishCoreJournal(reopened, input);
    const deletion = decodeExecutionJournalInvocation(first!);
    expect(deletion.ref).toEqual({ execution: f.intent.execution.ref, stepId: f.intent.stepId });
    expect(deletion.control.authorityRefs).toEqual(
      expect.arrayContaining([
        completed.ref.execution.executionId,
        completed.ref.stepId,
        completed.control.invocationId,
      ])
    );
    expect(await publishCoreJournal(reopened, input)).toBe(first);
    await publishCoreJournal(reopened, {
      kind: 'idle-settle',
      state: 'completed',
      processWitness: f.input.processWitness,
      intentJson: encodeExecutionJournalValue({
        ...f.intent,
        control: deletion.control,
        carriage: deletion.carriage,
      }),
      resultFingerprint: await deliver('sandbox.delete'),
    });
    expect(hasIdleCleanupExecution(reopened, session)).toBe(true);
    expect(
      readAdmittedTestNanoHost(reopened, (sqlite) =>
        readConsumedIdleDelete(reopened, session, { sqlite })
      )
    ).toMatchObject({ kind: 'idle-deleted', requestId: f.intent.carriage.requestId });
    expect(readExecutionJournalRoot(reopened, predecessor.ref.execution).revision).toBe(
      predecessor.revision
    );
    expect(f.readOriginal(reopened)).toEqual(f.original);
  } finally {
    reopened.sqlite.close();
  }
});

it.each(['file.export', 'workspace.collect'] as const)(
  'admits independent %s requests after settlement and retains duplicate-key protection',
  async (operation) => {
    const f = await createIdleCleanupFixture();
    const body =
      operation === 'file.export'
        ? {
            finalStatusAccepted: true,
            maxByteLength: 65536,
            presence: 'required',
            relativePath: 'events.jsonl',
            sandboxId: f.input.sandboxId,
            slot: 'session',
            terminalBarrierProved: true,
          }
        : {
            mode: 'baseline',
            collectionId: 'baseline',
            sandboxId: f.input.sandboxId,
            attemptNonce: 'first',
          };
    const firstIntent = idleIntent(f, operation, body);
    const secondIntent = idleIntent(
      f,
      operation,
      operation === 'file.export'
        ? { ...body, relativePath: 'items.jsonl' }
        : { ...body, attemptNonce: 'second' }
    );
    expect(secondIntent.carriage.requestId).not.toBe(firstIntent.carriage.requestId);
    expect(secondIntent.control.inputRefs.at(-1)).not.toBe(firstIntent.control.inputRefs.at(-1));
    const { completed } = await settleIdleIntent(f, firstIntent);
    const secondInput = { ...f.input, intentJson: encodeExecutionJournalValue(secondIntent) };
    const second = decodeExecutionJournalInvocation(
      (await publishCoreJournal(f.coreDb, secondInput))!
    );
    expect(second.ref).toEqual({
      execution: secondIntent.execution.ref,
      stepId: secondIntent.stepId,
    });
    expect(second.ref).not.toEqual(completed.ref);
    expect(second.control.inputRefs).toEqual(secondIntent.control.inputRefs);
    await expect(publishCoreJournal(f.coreDb, secondInput)).rejects.toThrow(
      'Core idle cleanup key already exists; inspect retained result only.'
    );
    expect(readExecutionJournalInvocation(f.coreDb, completed.ref)).toEqual(completed);
    const inspected = readExecutionJournalInvocation(f.coreDb, second.ref);
    expect(inspected.ref).toEqual(second.ref);
    expect(inspected.control).toEqual(second.control);
    expect(inspected.clock).toEqual(second.clock);
  }
);

it('refuses two true original bridge effects instead of selecting one for Delete', async () => {
  const f = await createIdleCleanupFixture();
  const bridge = idleIntent(f, 'bridge.close', {
    attemptId: f.attemptId,
    sandboxId: f.input.sandboxId,
  });
  const { completed, predecessor } = await settleIdleIntent(f, bridge);
  const otherRequestId = 'f'.repeat(64);
  expect(completed.carriage.requestId).not.toBe(otherRequestId);
  // Historical conflict uses the public journal writer, not invented SQL rows or a fake receipt.
  const other = controlStoreFor(f.coreDb.sqlite).write(() =>
    writeExecutionJournalIntent(f.coreDb, {
      ...bridge,
      execution: {
        ...bridge.execution,
        ref: { ...bridge.execution.ref, executionId: `idle-cleanup:${otherRequestId}` },
        workId: otherRequestId,
      },
      stepId: `effect:${otherRequestId}`,
      carriage: { ...bridge.carriage, requestId: otherRequestId },
      control: {
        ...completed.control,
        outputRefs: [],
        workId: otherRequestId,
        operationId: otherRequestId,
        invocationId: randomUUID(),
      },
    })
  );
  expect(other.ref).not.toEqual(completed.ref);
  await expect(publishCoreJournal(f.coreDb, { ...f.input, predecessor })).rejects.toThrow(
    'Original idle cleanup history is ambiguous.'
  );
  expect(readExecutionJournalInvocation(f.coreDb, other.ref)).toMatchObject({
    ref: other.ref,
    state: 'intent',
    control: other.control,
    carriage: other.carriage,
    clock: other.clock,
  });
  expect(readExecutionJournalInvocation(f.coreDb, completed.ref)).toEqual(completed);
});
