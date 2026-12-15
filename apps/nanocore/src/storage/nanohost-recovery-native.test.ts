import { randomUUID } from 'node:crypto';
// openkit-test-platform: posix
import { once } from 'node:events';
import { copyFileSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { AgentEnvironmentPackageSchema } from '@openkit/config-schema';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import type { WorkerCanonicalEventRecord } from '@openkit/worker-protocol';
import { expect, it, onTestFinished, vi } from 'vitest';
import { currentSchedulerAdmissionWorkspaceAuthority } from '../auth/operation-authorizer.js';
import {
  type BootNanoHostCleanupOwners,
  cleanupNanoHostPreparation,
} from '../bootstrap/nanohost-recovery.js';
import { FsStore } from '../lib/store.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { recordCoreHarnessConsumption } from '../runtime/core-journal-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  closeSchedulerExecutionAttemptWithFence,
  createSchedulerExecutionAttempt,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
  recordSchedulerExecutionGrantInDb,
  requireSchedulerExecutionAttempt,
  schedulerExecutionCorrelation,
} from '../runtime/execution-attempt-records.js';
import {
  CORE_SCHEDULER_EXECUTION_DEFINITION,
  readExecutionJournalEndedStep,
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from '../runtime/execution-journal.js';
import type { ExecutionJournalIntent } from '../runtime/execution-step-journal.js';
import { requireHarnessLoginBinding } from '../runtime/harness-login-authority.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import {
  claimNanoHostIdleSandboxDrain,
  restoreNanoHostSandboxAdmissionIfSafe,
  type WriteNanoHostIdleSandboxLifecycle,
} from '../runtime/nanohost-harness.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import type { NanoHostEnvironmentRead } from '../runtime/native-environment.js';
import { listWorkspaceRuntimeEvidence } from '../runtime/runtime-evidence.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import {
  getWorkerBackendSession,
  readNanoHostWorkerRouteBinding,
} from '../runtime/worker-backend-session-records.js';
import {
  getWorkerControlAcceptedFinalStatus,
  waitForWorkerControlFinalStatus,
  writeWorkerControlAcceptedRecord,
} from '../runtime/worker-control-records.js';
import {
  acceptWorkerControlSequence,
  inspectNanoHostWorkerFinalSequences,
  workerFinalSequenceInputs,
} from '../runtime/worker-control-sequences.js';
import type { WorkerGovernanceBackend } from '../runtime/worker-governance-backend.js';
import {
  beginWorkerTurnJournalStep,
  endWorkerTurnJournalStep,
  prepareWorkerTurnJournalIntents,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import {
  activateWorkerStorageAttachment,
  createWorkerStorageBinding,
  getWorkerStorageBinding,
  reserveWorkerStorageAttachment,
  workerStorageSchedulerRows,
} from '../runtime/worker-storage-binding-records.js';
import {
  releaseWorkerStorageAttachment,
  type WriteNanoHostStorageRelease,
  workerStorageDefaultWorkSlotRef,
} from '../runtime/worker-storage-bindings.js';
import { verifyWorkspaceCaptureAtGateInDb } from '../runtime/workspace-reconciliation-read.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readTestEvidence,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  recordTestAgentEnvironmentPackage,
} from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testHarnessJoin } from '../test-support/nanohost-harness.js';
import { openNanoHostTestOwner } from '../test-support/nanohost-owner.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { fixtureSandboxIdentity as nanoHostBackendSessionId } from '../test-support/sandbox-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import { createTestWorkspaceDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { ControlProductPreconditionError } from './control-product-writer.js';
import { commandInputHash } from './control-store-input.js';
import {
  getControlStoreWorkerClient,
  type NanoHostOwnerBinding,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  admitNanoHostWorkerFinalInDb,
  closeNanoHostFailedStartInDb,
  inspectAcceptedNanoHostFinalInDb,
  inspectCoreNanoHostTerminalRelease,
  nanoHostTerminalReleaseWorkspaceStep,
  observeAcceptedNanoHostFinalInDb,
  releaseCoreNanoHostTerminalInDb,
  verifyNanoHostCleanupSubmitPlacement,
} from './core-journal-native.js';
import type { NanoHostSnapshotRead } from './core-write-reads.js';
import { arm, observe, within } from './core-write-witness-journal.fixture.js';
import { openCoreDb, openCoreReadDb, openWorkspaceReadDb, serverStoragePath } from './db.js';
import { applyMigrations } from './migrate.js';
import type { NanoHostWorkerRecoveryState } from './nanohost-recovery-codecs.js';
import {
  type NanoHostRecoveryLease,
  type NanoHostRecoveryMutation,
  readNanoHostCleanupOnly,
  readNanoHostPhysicalCleanupReceipt,
  readNanoHostRecoveryLease,
  verifyNanoHostTerminalDrainAndRevocation,
} from './nanohost-recovery-native.js';
import {
  nanoHostWorkerFinalDecisionFingerprint,
  readRetainedNanoHostSubmission,
} from './nanohost-submitted-lease.js';
import {
  inspectNanoHostWorkerBinding,
  nanoHostWorkerBindingLiveness,
  resolveAdmittedNanoHostFinalBinding,
  resolveAdmittedNanoHostWorkerBinding,
} from './nanohost-worker-binding.js';
import {
  type ControlWorkerFinalStatusCommand,
  WorkerFinalStatusRefusal,
} from './worker-control-final-status-codecs.js';
import type { ControlWorkerHeartbeatCommand } from './worker-control-heartbeat-codecs.js';
import type { ControlWorkerRecordCommand } from './worker-control-record-codecs.js';
import { nativeProductScope } from './workspace-file-records.js';

const created = '2026-11-21T00:00:00.000Z';
const startupDeadline = '2026-11-21T00:01:00.000Z';
const deadline = '2026-11-21T02:00:01.000Z';
const acceptedAt = '2026-11-21T00:00:01.000Z';
const classifiedAt = '2026-11-21T00:00:04.000Z';
const attemptId = testEntityId('attempt', 'admitted-native-recovery');
const workspaceId = testEntityId('ws', 'admitted-native-recovery');
const threadId = testEntityId('th', 'admitted-native-recovery');
const turnId = testEntityId('tu', 'admitted-native-recovery');
const launchId = testEntityId('launch', 'admitted-native-recovery');
const deploymentId = testEntityId('dep', 'admitted-native-recovery');
const targetId = 'recovery-target';
const physicalEpoch = 'hepoch_019af584-0000-7abc-8123-456789abcdef';
const processKeyHash = 'b'.repeat(43);
const inputRef = 'admitted-recovery-package';
const sandboxIncarnation = testEntityId('sbxi', 'admitted-native-recovery');
const backendSessionId = nanoHostBackendSessionId(sandboxIncarnation, inputRef);
const bindingRef = 'admitted-recovery-binding';
const operationId = commandInputHash({ attemptId, inputRef, operation: 'submit' });
const lease: NanoHostRecoveryLease = {
  grant: {
    execution: { owner: { kind: 'server' }, executionId: attemptId },
    attemptId,
    turnId,
    backendId: 'nanohost',
    bindingRef,
    inputRef,
    operationId,
    generation: '1',
    deadline,
  },
  attempt: {
    attemptId,
    workspaceId,
    threadId,
    turnId,
    launchId,
    bindingRef,
    inputRef,
    operationId,
    queueEntryId: 'original-queue',
    backendId: 'nanohost',
    phase: 'open',
    disposition: 'accepted',
    preparationInputJson: '{}',
    deadline,
    terminalCause: null,
    outcomeRef: null,
    fenceRef: null,
    createdAt: created,
    updatedAt: created,
  },
};

async function fixture(mode: 'live' | 'queued' = 'live') {
  const owner = openNanoHostTestOwner();
  const target = { targetId, identityId: targetId, deploymentId, observedAt: created };
  await owner.transition({ kind: 'allocate', ...target });
  await owner.transition({
    kind: 'ready',
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    ...target,
    connectionGeneration: 1,
    physicalEpoch,
    freshEmpty: true,
    ready: true,
    predecessorFenced: true,
  });
  owner.setup((sqlite) =>
    sqlite
      .prepare(`INSERT INTO worker_backend_sessions (
      attempt_id, workspace_id, thread_id, turn_id, launch_id, package_snapshot_id,
      backend_kind, deployment_id, backend_session_id, staging_directory_ref,
      workspace_handoff_state, state, created_at, updated_at, runtime_target_id,
      origin_physical_epoch, backend_lineage_json, sandbox_binding_ref, worker_route_binding_json
    ) VALUES (?, ?, ?, ?, ?, ?, 'openshell', ?, '${backendSessionId}', 'original-staging',
              'complete', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        attemptId,
        workspaceId,
        threadId,
        turnId,
        launchId,
        inputRef,
        deploymentId,
        mode === 'queued' ? 'materialized' : 'launching',
        created,
        created,
        targetId,
        physicalEpoch,
        '{"imageRef":"registry.example/worker"}',
        bindingRef,
        mode === 'queued'
          ? null
          : canonicalJsonText({
              version: 1,
              operationId,
              generation: '1',
              deadline,
              control: 'a'.repeat(64),
              inference: 'b'.repeat(64),
              capability: 'c'.repeat(64),
              harnessInstanceId: 'original-harness',
              harnessOperationId: 'd'.repeat(64),
              harnessSequence: 1,
            })
      )
  );
  const worker = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const Database = require(workerData.database);
    const modules = Promise.all(workerData.modules.map((url) => import(url)));
    parentPort.on('message', async (command) => {
      const sqlite = new Database(workerData.path, { fileMustExist: true });
      sqlite.pragma('synchronous = FULL');
      try {
        const [native, heartbeat, final, harness, db, record, storage, journal, protocol, idle] = await modules;
        const result = sqlite.transaction(() => {
          if (command.kind === 'storage-purge') {
            const coreDb = db.openCoreReadDb(command.dataRoot);
            try {
              return coreDb.sqlite.transaction(() =>
                storage.applyControlWorkerStorageBinding({ sqlite }, command.input, { coreDb })
              )();
            } finally {
              coreDb.sqlite.close();
            }
          }
          if (command.kind === 'submit')
            return native.applyNanoHostWorkerSubmission(sqlite, command.input);
          if (command.kind === 'storage-release')
            return storage.applyControlWorkerStorageBinding({ sqlite }, command.input);
          if (command.kind === 'pinned-recovery') {
            const core = db.openCoreReadDb(command.dataRoot);
            const workspace = command.input.cleanupResult?.kind === 'workspace-cleaned'
              ? db.openAdmittedWorkspaceReadDb(command.dataRoot, command.input.lease.attempt.workspaceId)
              : null;
            try {
              const apply = () => core.sqlite.transaction(() => native.applyNanoHostRecoveryMutation(
                sqlite, command.input,
                (session) => journal.verifyNanoHostCleanupSubmitPlacement(core, sqlite, command.input.lease, session),
                {
                  readIdleDelete: (session) => idle.readConsumedIdleDelete(core, session),
                  verifyWorkspaceCleanup: (proof, session) =>
                    workspace !== null &&
                    native.matchesNanoHostCleanupInspection(workspace, proof, session, 'completed'),
                }
              )).deferred();
              return workspace ? workspace.sqlite.transaction(apply).deferred() : apply();
            } finally {
              workspace?.sqlite.close();
              core.sqlite.close();
            }
          }
          if (command.kind === 'retire-audited-orphan') {
            const core = db.openCoreReadDb(command.dataRoot);
            try {
              return core.sqlite.transaction(() => {
                const { input, audit } = command;
                const { session, proof } = native.readNanoHostRecoveryLease(sqlite, input.lease);
                return native.applyNanoHostAuditedOrphanRetirement(
                  sqlite, input, audit,
                  protocol.hashNanoHostRecoveryObservation({ lease: input.lease, session, proof }),
                  (original) => journal.verifyNanoHostCleanupSubmitPlacement(core, sqlite, input.lease, original),
                  (cleanup) => journal.inspectCoreNanoHostOrphanAudit(core, cleanup)
                );
              }).deferred();
            } finally {
              core.sqlite.close();
            }
          }
          if (['dispatch', 'mixed-harness', 'idle-sandbox', 'pinned-heartbeat', 'pinned-record'].includes(command.kind)) {
            const coreDb = db.openCoreReadDb(command.dataRoot);
            try {
              return coreDb.sqlite.transaction(() => {
                if (command.kind === 'pinned-heartbeat')
                  return heartbeat.applyControlWorkerHeartbeat({ sqlite, coreDb, input: command.input });
                if (command.kind === 'pinned-record')
                  return record.applyControlWorkerRecord({
                    sqlite, coreDb, input: command.input, observedAt: command.observedAt,
                  });
                return harness.applyControlHarnessLifecycle(
                  { sqlite }, command.input, { coreDb, idleSandbox: command.authority }
                );
              })();
            } finally {
              coreDb.sqlite.close();
            }
          }
          if (command.kind === 'worker-heartbeat')
            return heartbeat.applyControlWorkerHeartbeat({ sqlite, original: command.original, input: command.input });
          if (command.kind === 'worker-final')
            return final.applyControlWorkerFinalStatus({ sqlite, original: command.original, input: command.input, decision: command.decision });
          if (command.kind === 'initialize')
            return native.initializeNanoHostRecoveryLease(sqlite, command.lease, command.proof);
          if (command.kind === 'heartbeat')
            return native.recordNanoHostRecoveryHeartbeat(sqlite, command.lease, command.input);
          if (command.kind === 'component-physical')
            return native.applyNanoHostRecoveryMutation(sqlite, command.input, () => true);
          return native.applyNanoHostRecoveryMutation(sqlite, command.input);
        }).immediate();
        parentPort.postMessage({ ok: true, result });
      } catch (error) {
        parentPort.postMessage({ ok: false, message: error.message, code: error.code, status: error.status });
      } finally {
        sqlite.close();
      }
    });
  `,
    {
      eval: true,
      workerData: {
        path: owner.sqlite.name,
        database: createRequire(import.meta.url).resolve('better-sqlite3'),
        modules: [
          new URL('../../dist/storage/nanohost-recovery-native.js', import.meta.url).href,
          new URL('../../dist/storage/worker-control-heartbeat-native.js', import.meta.url).href,
          new URL('../../dist/storage/worker-control-final-status-native.js', import.meta.url).href,
          new URL('../../dist/storage/harness-lifecycle-native.js', import.meta.url).href,
          new URL('../../dist/storage/db.js', import.meta.url).href,
          new URL('../../dist/storage/worker-control-record-native.js', import.meta.url).href,
          new URL('../../dist/storage/worker-storage-binding-native.js', import.meta.url).href,
          new URL('../../dist/storage/core-journal-native.js', import.meta.url).href,
          new URL('../../dist/storage/control-store-worker-protocol.js', import.meta.url).href,
          new URL('../../dist/runtime/execution-reconciler.js', import.meta.url).href,
          new URL('../../dist/auth/workspace-membership-native.js', import.meta.url).href,
        ],
      },
    }
  );
  onTestFinished(async () => {
    await worker.terminate();
  });
  async function send(command: object) {
    const replied = once(worker, 'message');
    worker.postMessage(command);
    const [reply] = await replied;
    if (!reply.ok)
      throw Object.assign(new Error(reply.message), { code: reply.code, status: reply.status });
    return reply.result;
  }
  const startup: NanoHostWorkerRecoveryState = {
    version: 1,
    sessionCompatibilityKey: 'original-compatibility',
    startupDeadline,
    heartbeatTimeoutMs: 10_000,
    heartbeatDeadline: startupDeadline,
    lastAcceptedHeartbeatAt: null,
    lastWorkerSequence: null,
    workerProcessKeyHash: null,
    recoveryState: null,
    recoveryDeadline: null,
  };
  if (mode === 'live') {
    await send({ kind: 'initialize', lease, proof: startup });
    await send({ kind: 'heartbeat', lease, input: { sequence: 0, acceptedAt, processKeyHash } });
    await send({ kind: 'heartbeat', lease, input: { sequence: 1, acceptedAt } });
  }
  const read = () => readNanoHostRecoveryLease(owner.sqlite, lease);
  const mutate = (input: NanoHostRecoveryMutation) => send({ kind: 'mutation', input });
  return { owner, target, read, mutate, send };
}

/** Gives the fixture the backend identity used by the original fixed-effect request derivation. */
function setCleanupBackendId(f: Awaited<ReturnType<typeof fixture>>) {
  f.owner.setup((sqlite) =>
    sqlite
      .prepare('UPDATE worker_backend_sessions SET backend_session_id = ? WHERE attempt_id = ?')
      .run(backendSessionId, attemptId)
  );
}

it('refuses a cleanup transition with stale Native session or recovery proof', async () => {
  const f = await fixture();
  const original = f.read();
  const cleanup = {
    lease: { ...lease, attempt: { ...lease.attempt, phase: 'closing' } },
    expectedSession: original.session,
    expectedRecovery: original.proof,
    kind: 'transition',
    toState: 'cleanup-pending',
    target: f.target,
    observedAt: classifiedAt,
  } as const;
  await expect(
    f.mutate({
      ...cleanup,
      expectedSession: { ...original.session, backendSessionId: 'different-session' },
    })
  ).rejects.toThrow('ownership changed');
  await expect(
    f.mutate({
      ...cleanup,
      expectedRecovery: { ...original.proof, lastWorkerSequence: 0 },
    })
  ).rejects.toThrow('ownership changed');
  expect(f.read()).toEqual(original);
});

const lineage = { workspaceId, threadId, turnId, launchId, packageSnapshotId: inputRef };
const original = { lease, requestId: null };
const binding = { sandboxBindingRef: bindingRef, lineage, tokenHash: 'a'.repeat(64) };

async function queuedSubmission(seedHarness = true) {
  const f = await fixture('queued');
  const operationId = 'd'.repeat(64);
  const body = canonicalJsonText({
    aepRef: 'session-package',
    contextPackageId: 'context-package',
    contextRef: 'context',
    turnSequence: 0,
    leaseId: attemptId,
    packageSnapshotId: inputRef,
    turnId,
    deadline,
    workspaceId,
    threadId,
    launchId,
    harnessHandleId: 'session-binding',
    workerControlTokenHash: binding.tokenHash,
    inferenceTokenHash: 'b'.repeat(64),
    capabilityTokenHash: 'c'.repeat(64),
  });
  if (seedHarness)
    sandboxFixture(f.owner.sqlite.name)('queued', {
      targetId,
      physicalEpoch,
      body,
      claim: testHarnessJoin({
        workspaceId,
        threadId,
        launchId,
        attemptId,
        turnId,
        sandboxRuntimeId: sandboxIncarnation,
        harnessInstanceId: 'harness',
        harnessHandleId: 'session-binding',
        harnessSequence: 1,
        timestamp: created,
        originalLaunchRef: operationId,
      }),
    });
  const input = {
    lease,
    placement: {
      workspaceId,
      threadId,
      launchId,
      runtimeTargetId: targetId,
      identityId: targetId,
      deploymentId,
      physicalEpoch,
    },
    command: { harnessInstanceId: 'harness', operationId, sequence: 1 },
    observedAt: acceptedAt,
  };
  const submit = (arg = input) => f.send({ kind: 'submit', input: arg });
  return { ...f, input, submit };
}

it('binds only the exact queued submission and preserves the first startup clock across retry', async () => {
  const f = await queuedSubmission();
  await expect(
    f.submit({
      ...f.input,
      command: { ...f.input.command, sequence: 2 },
    })
  ).rejects.toThrow('exact queued command');
  expect(getWorkerBackendSession(f.owner, attemptId)?.state).toBe('materialized');
  expect(readNanoHostWorkerRouteBinding(f.owner, lease.grant)).toBeNull();
  await expect(f.submit()).resolves.toMatchObject({ state: 'launching' });
  await f.owner.reopen();
  const before = f.read();
  expect(before.proof).toMatchObject({
    startupDeadline: '2026-11-21T00:25:00.000Z',
    heartbeatDeadline: '2026-11-21T00:25:00.000Z',
    heartbeatTimeoutMs: 30_000,
    lastWorkerSequence: null,
  });
  expect(before.attempt).toMatchObject({
    workerControlTokenHash: binding.tokenHash,
    workerInferenceTokenHash: 'b'.repeat(64),
    workerCapabilityTokenHash: 'c'.repeat(64),
  });
  await f.submit({ ...f.input, observedAt: classifiedAt });
  expect(f.read()).toEqual(before);
});

function heartbeatPayload(): ControlWorkerHeartbeatCommand {
  return {
    ...binding,
    payload: {
      acceptedAt,
      request: {
        schemaVersion: 2,
        lineage,
        operation: 'heartbeat',
        sequence: 0,
        body: { status: 'starting', processKeyHash },
      },
    },
  };
}

it('accepts liveness only for a new Native heartbeat sequence and rejects conflicting replay', async () => {
  const f = await queuedSubmission();
  await f.submit();
  const input = heartbeatPayload();
  const heartbeat = (command: ControlWorkerHeartbeatCommand) =>
    f.send({ kind: 'worker-heartbeat', original, input: command });
  await expect(heartbeat(input)).resolves.toMatchObject({
    duplicate: false,
    nextExpectedSequence: 1,
  });
  await f.owner.reopen();
  const first = f.read().proof;
  await expect(
    heartbeat({
      ...input,
      payload: { ...input.payload, acceptedAt: classifiedAt },
    })
  ).resolves.toMatchObject({ duplicate: true, nextExpectedSequence: 1 });
  expect(f.read().proof).toEqual(first);
  await expect(
    heartbeat({
      ...input,
      payload: {
        ...input.payload,
        request: {
          ...input.payload.request,
          body: { ...input.payload.request.body, message: 'different' },
        },
      },
    })
  ).rejects.toThrow('already accepted with different content');
  expect(f.read().proof).toEqual(first);

  const observed = inspectNanoHostWorkerBinding(f.owner.sqlite, original, binding);
  expect(observed.status).toBe('accepted');
  if (observed.status === 'accepted')
    expect(nanoHostWorkerBindingLiveness(observed, classifiedAt).status).toBe('accepted');
  expect(
    inspectNanoHostWorkerBinding(f.owner.sqlite, original, {
      ...binding,
      tokenHash: 'b'.repeat(64),
    })
  ).toMatchObject({ status: 'rejected', reason: 'binding-not-found' });
  expect(
    inspectNanoHostWorkerBinding(f.owner.sqlite, original, {
      ...binding,
      lineage: { ...lineage, requestId: 'another-request' },
    })
  ).toMatchObject({ status: 'rejected', reason: 'lineage-mismatch' });
  const closing = inspectNanoHostWorkerBinding(
    f.owner.sqlite,
    {
      ...original,
      lease: { ...lease, attempt: { ...lease.attempt, phase: 'closing' } },
    },
    binding
  );
  expect(closing.status).toBe('accepted');
  if (closing.status === 'accepted')
    expect(nanoHostWorkerBindingLiveness(closing, classifiedAt)).toMatchObject({
      status: 'rejected',
      reason: 'attempt-not-live',
    });
});

it('requires the exact Core final decision and replays only the same retained Native final', async () => {
  const f = await queuedSubmission();
  await f.submit();
  const input: ControlWorkerFinalStatusCommand = {
    ...binding,
    payload: {
      terminalData: { status: 'completed', stopReason: 'end_turn', evidenceManifestDigests: {} },
      sequence: 0,
      acceptedAt,
      eventAcceptedAt: acceptedAt,
    },
  };
  const decision = {
    kind: 'decided',
    grant: lease.grant,
    fingerprint: nanoHostWorkerFinalDecisionFingerprint(input),
    acceptedAt,
    eventAcceptedAt: acceptedAt,
  };
  const decided = {
    ...original,
    lease: {
      ...lease,
      attempt: { ...lease.attempt, phase: 'closing', terminalCause: 'worker-final-status' },
    },
  };
  const final = (args: object) =>
    f.send({ kind: 'worker-final', original: decided, input, decision, ...args });
  await expect(
    final({ decision: { ...decision, fingerprint: 'other-occurrence' } })
  ).rejects.toThrow('precondition failed');
  await expect(final({ decision: null })).rejects.toThrow('precondition failed');
  expect(getWorkerControlAcceptedFinalStatus(f.owner, lineage)).toBeNull();
  await expect(final({})).resolves.toMatchObject({
    finalStatusDuplicate: false,
    eventDuplicate: false,
  });
  await f.owner.reopen();
  const settled = getWorkerControlAcceptedFinalStatus(f.owner, lineage);
  expect(settled).toMatchObject({ status: 'completed', acceptedAt });
  const closed = {
    ...decided,
    lease: { ...decided.lease, attempt: { ...decided.lease.attempt, phase: 'closed' } },
  };
  await expect(
    final({ original: closed, decision: { ...decision, kind: 'replay' } })
  ).resolves.toMatchObject({ finalStatusDuplicate: true, eventDuplicate: true });
  const changed = { ...input, payload: { ...input.payload, sequence: 1 } };
  await expect(
    final({
      original: closed,
      input: changed,
      decision: {
        ...decision,
        kind: 'replay',
        fingerprint: nanoHostWorkerFinalDecisionFingerprint(changed),
      },
    })
  ).rejects.toThrow('exact final-status replay');
  expect(getWorkerControlAcceptedFinalStatus(f.owner, lineage)).toEqual(settled);
  f.owner.setup((sqlite) =>
    sqlite.prepare("DELETE FROM worker_control_records WHERE operation='event_append'").run()
  );
  await expect(
    final({ original: closed, decision: { ...decision, kind: 'replay' } })
  ).rejects.toThrow('exact final-status replay');
  expect(
    f.owner.sqlite
      .prepare("SELECT 1 FROM worker_control_records WHERE operation='event_append'")
      .get()
  ).toBeUndefined();
});

async function admitOriginal(prepareWorkspace = false, submitNative = true) {
  const f = await queuedSubmission(submitNative);
  const root = mkdtempSync(join(tmpdir(), 'nanohost-original-binding-'));
  // The real binding runs this gate in the storage worker; this Native fixture has no Core root.
  const verifyCaptureAtGate: NanoHostOwnerBinding['verifyCaptureAtGate'] = async (input) =>
    ('sandboxBindingRef' in input
      ? readNanoHostWorkspaceCaptureAnchors({ sqlite: f.owner.sqlite }, input.sandboxBindingRef)
      : [getWorkerBackendSession({ sqlite: f.owner.sqlite }, input.attemptId)]
    ).flatMap((anchor) => {
      if (!anchor) throw new Error('Workspace capture anchor is absent.');
      const workspace = openWorkspaceReadDb(root, anchor.workspaceId);
      try {
        return verifyWorkspaceCaptureAtGateInDb(
          workspace,
          anchor,
          'requiredBoundary' in input ? input.requiredBoundary : undefined,
          'successorAttemptId' in input ? input.successorAttemptId : undefined
        );
      } finally {
        workspace.sqlite.close();
      }
    });
  Object.assign(f.owner.storage.owner, { verifyCaptureAtGate });
  const core = openCoreDb(root);
  onTestFinished(() => disposeTestStore(root, core));
  applyMigrations(core);
  const userId = ensureLocalUser(core);
  const actor = { kind: 'user' as const, id: userId };
  const store = prepareWorkspace ? new FsStore({ dataRoot: root }) : null;
  await store
    ?.importWorkspaceSnapshot({
      workspace: {
        id: workspaceId,
        name: 'Native Closeout',
        kind: 'general',
        status: 'active',
        counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
        createdAt: created,
        updatedAt: created,
      },
      notebookInitialization: {
        requestId: randomUUID(),
        producer: actor,
        instructionReference: 'fixture:native-closeout',
      },
      threads: [],
      turns: [],
      knowledge: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
    })
    .catch((cause: unknown) => {
      throw new Error('Publish exact test Workspace.', { cause });
    });
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: userId });
  const entry = createSchedulerAdmissionEntry(core, {
    queueEntryId: 'native-join-queue',
    backendId: 'nanohost',
    triggerActor: actor,
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Inspect the original Native binding.'),
    requestedAgentId: submitNative ? 'agent_worker' : createTestAgentSetup().manifest.id,
  });
  const now = () => created;
  createSchedulerExecutionAttempt(core, { entry, attemptId, preparationInput: {}, now });
  bindSchedulerExecutionAttemptSession(core, { attemptId, launchId, now });
  finalizeSchedulerExecutionAttemptInput(core, { attemptId, inputRef, bindingRef, now });
  expect(readRetainedNanoHostSubmission(core, attemptId)).toBeNull();
  const dispatch = () =>
    f.send({
      kind: 'dispatch',
      dataRoot: root,
      input: {
        kind: 'operation.dispatch',
        sandboxIntegrationBindingRef: 'sandbox-integration',
        observedAt: acceptedAt,
      },
    });
  if (submitNative) await expect(dispatch()).rejects.toThrow('original admitted submission');
  expect(getWorkerBackendSession(f.owner, attemptId)?.state).toBe('materialized');

  const span = {
    traceId: '1'.repeat(32),
    spanId: '1'.repeat(16),
    flags: 1,
    name: 'original submit',
    kind: 'INTERNAL' as const,
    startTimeUnixNano: BigInt(Date.parse(created)) * 1_000_000n,
    endTimeUnixNano: null,
    status: { code: 'UNSET' as const },
    attributes: [],
    droppedAttributesCount: 0,
    events: [],
    droppedEventsCount: 0,
    links: [],
    droppedLinksCount: 0,
    instrumentationScope: {
      name: 'nanohost-k8-fixture',
      attributes: [],
      droppedAttributesCount: 0,
    },
    resource: { attributes: [], droppedAttributesCount: 0 },
  };
  const intent: ExecutionJournalIntent = {
    execution: {
      ref: lease.grant.execution,
      definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
      workId: turnId,
      fingerprint: entry.inputHash,
      exclusionRefs: [`workspace:${workspaceId}`, `thread:${threadId}`, `turn:${turnId}`],
      span,
    },
    stepId: 'original-native-submission',
    parentStepId: null,
    parent: null,
    inspectedStep: null,
    carriage: { operation: 'submit', requestId: 'submit-once', sequence: null, bindingRef },
    control: {
      definitionVersion: CORE_SCHEDULER_EXECUTION_DEFINITION,
      kind: 'admit',
      target: { backendKind: 'nanohost', targetId, allocationRef: null },
      workId: turnId,
      operationId,
      attemptId,
      invocationId: operationId,
      actor,
      inputRefs: [inputRef],
      outputRefs: [],
      fingerprint: 'b'.repeat(64),
      permittingDecisionRef: null,
      authorityRefs: [
        entry.queueEntryId,
        commandInputHash({
          runtimeTargetId: targetId,
          identityId: getNanoHostRuntimeTarget(f.owner, targetId)!.identityId,
          deploymentId,
          physicalEpoch,
          connectionGeneration: 1,
          workspaceId,
          threadId,
          launchId,
        }),
      ],
      retryDeclarationRef: null,
      retryPermitted: false,
      deadlineUnixNano: null,
      physicalFenceRefs: [],
    },
    span: { ...span, spanId: '2'.repeat(16), parentSpanId: span.spanId },
  };
  const grant = core.sqlite.transaction(() =>
    recordSchedulerExecutionGrantInDb(
      core,
      {
        proposal: intent,
        attemptId,
        operationId,
        generation: '1',
        submission: true,
        now: () => acceptedAt,
      },
      () => true
    )
  )().grant;
  const retained = readRetainedNanoHostSubmission(core, attemptId);
  expect(retained?.lease.grant).toEqual(grant);
  expect(retained).toBeTruthy();
  const input = { sandboxBindingRef: bindingRef, lineage };
  expect(resolveAdmittedNanoHostWorkerBinding(core, f.owner.sqlite, input, acceptedAt)).toEqual({
    status: 'rejected',
    reason: 'binding-not-found',
  });
  if (!submitNative) return { f, root, core, store, actor, input, now, retained };
  f.owner.setup((sqlite) =>
    sqlite.prepare('UPDATE nanohost_runtime_targets SET connection_generation = 2').run()
  );
  await expect(dispatch()).rejects.toThrow();
  expect(getWorkerBackendSession(f.owner, attemptId)?.state).toBe('materialized');
  expect(readNanoHostWorkerRouteBinding(f.owner, grant)).toBeNull();
  f.owner.setup((sqlite) =>
    sqlite.prepare('UPDATE nanohost_runtime_targets SET connection_generation = 1').run()
  );
  const previousOperationId = '9'.repeat(64);
  const previousResult = (maxActiveTurns: number) =>
    canonicalJsonText({
      schemaVersion: 2,
      harnessInstanceId: f.input.command.harnessInstanceId,
      operationId: previousOperationId,
      sequence: 0,
      disposition: 'succeeded',
      body: {
        state: 'open',
        nativeHandleState: 'pending',
        nativeHandleDigest: null,
        maxActiveTurns,
      },
    });
  const retainPreviousResult = (bytes: string) =>
    f.owner.setup((sqlite) =>
      sqlite
        .prepare('UPDATE harness_instance_records SET result_json = ?, result_fingerprint = ?')
        .run(bytes, sha256Hex(bytes))
    );
  retainPreviousResult(previousResult(1));
  await expect(dispatch()).resolves.toBeNull();
  const consumed = previousResult(2);
  core.sqlite.transaction(() =>
    recordCoreHarnessConsumption(
      core,
      {
        harnessBindingRef: 'harness-binding',
        operationId: previousOperationId,
        sequence: 0,
        resultFingerprint: sha256Hex(consumed),
      },
      canonicalJsonText({ workspaceId, turnId, executionId: 'open-execution', stepId: 'open' }),
      acceptedAt
    )
  )();
  await expect(dispatch()).rejects.toThrow('retained consumer acknowledgement conflicts');
  expect(getWorkerBackendSession(f.owner, attemptId)?.state).toBe('materialized');
  expect(readNanoHostWorkerRouteBinding(f.owner, grant)).toBeNull();
  retainPreviousResult(consumed);
  await expect(dispatch()).resolves.toMatchObject({
    operation: 'turn.start',
    operationId: f.input.command.operationId,
    sequence: f.input.command.sequence,
  });
  await expect(dispatch()).resolves.toBeNull();
  return { f, root, core, store, actor, input, now, retained };
}

/** Uses the real FULL Native writer and only replaces the physical peer when a test injects a cut. */
function _cleanupFixtureBoot(
  fixture: Awaited<ReturnType<typeof admitOriginal>>,
  ports: Partial<BootNanoHostCleanupOwners> = {}
) {
  const { f, root, core } = fixture;
  const read = f.owner.storage.owner.read;
  const write = (input: NanoHostRecoveryMutation) =>
    f.send({ kind: 'pinned-recovery', input, dataRoot: root });
  const reconcileAcceptedFinalStatus = vi.fn();
  const owners: BootNanoHostCleanupOwners = {
    isTurnExecutionActive: () => false,
    cleanupClaimedBackendSession: vi.fn(async () => {
      throw new Error('Unexpected physical contact.');
    }),
    restoreClaimedCleanupResult: vi.fn(),
    inspectIdleCleanup: vi.fn(),
    commitPhysicalTransition: async (input) => ({ state: 'ready', value: await write(input) }),
    commitOrphanAudit: vi.fn(),
    commitOrphanRetirement: vi.fn(),
    ...ports,
  };
  const boot = bindBootNanoHostAttemptRecovery(
    {
      ...f.owner.storage.owner,
      readWorkerCompletion: read,
      afterWorkerControlAcknowledgement: async (next) => next(),
    } as NanoHostOwnerBinding,
    { coreDb: core, reconcileAcceptedFinalStatus },
    owners
  );
  return { boot, owners, write, reconcileAcceptedFinalStatus };
}

/** Reads the pre-claim admission from the original Core and Native fixture owners. */
function _cleanupRequest({ core, f }: Awaited<ReturnType<typeof admitOriginal>>) {
  const lease = readRetainedNanoHostSubmission(core, attemptId)!.lease;
  const { session, proof } = readNanoHostRecoveryLease(f.owner.sqlite, lease);
  const {
    launchId,
    backendSessionId,
    deploymentId,
    packageSnapshotId,
    runtimeTargetId,
    stagingDirectoryRef,
    transientProviderInstanceId,
  } = session;
  const identity = {
    launchId,
    backendKind: 'openshell' as const,
    backendSessionId,
    deploymentId,
    packageSnapshotId,
    runtimeTargetId,
    stagingDirectoryRef,
    transientProviderInstanceId,
  };
  return {
    lease,
    session,
    proof,
    identity,
    target: getNanoHostRuntimeTarget(f.owner, targetId)!,
    firstOperation: 'sandbox.delete' as const,
    finalDecision: null,
    now: () => deadline,
  };
}

/** Keeps the exact admitted final on Native until its real Core observer runs. */
async function _admitNativeOnlyFinal(fixture: Awaited<ReturnType<typeof admitOriginal>>) {
  const { core, f } = fixture;
  setCleanupBackendId(f);
  markSchedulerExecutionAttemptClosing(core, {
    attemptId,
    cause: 'turn-cancelled',
    now: () => acceptedAt,
  });
  const command: ControlWorkerFinalStatusCommand = {
    ...binding,
    payload: {
      terminalData: { status: 'cancelled', stopReason: 'aborted', evidenceManifestDigests: {} },
      sequence: 1,
      acceptedAt,
      eventAcceptedAt: acceptedAt,
    },
  };
  const decision = core.sqlite
    .transaction(() =>
      f.owner.sqlite
        .transaction(() => admitNanoHostWorkerFinalInDb(core, command, f.owner.sqlite))
        .deferred()
    )
    .immediate();
  await f.send({
    kind: 'worker-final',
    original: readRetainedNanoHostSubmission(core, attemptId),
    input: command,
    decision,
  });
  const finalDecision = inspectAcceptedNanoHostFinalInDb(core, f.owner.sqlite, attemptId);
  if (finalDecision.state !== 'native-only')
    throw new Error('Missing the original Native-only final.');
  return { command, finalDecision };
}

it('refuses a stale Native final before Core intake and preserves the valid cancellation replay', async () => {
  const { core, f, root, now, retained } = await admitOriginal();
  const append: WorkerCanonicalEventRecord = {
    schemaVersion: 1,
    kind: 'event',
    lineage,
    sequence: 7,
    event: {
      type: 'item.delta',
      data: { itemId: testEntityId('it', 'final-preflight-output'), delta: 'original output' },
    },
  };
  const write = (payload: ControlWorkerRecordCommand['payload']) =>
    f.send({
      kind: 'pinned-record',
      dataRoot: root,
      observedAt: acceptedAt,
      input: { ...binding, payload },
    });
  await expect(
    write({
      kind: 'sequence',
      operation: 'event_append',
      sequence: append.sequence,
      fingerprint: canonicalJsonText(append),
    })
  ).resolves.toMatchObject({ duplicate: false, nextExpectedSequence: 8 });
  await write({
    kind: 'record',
    operation: 'event_append',
    recordKey: '7',
    sequence: append.sequence,
    record: append,
    acceptedAt,
  });
  markSchedulerExecutionAttemptClosing(core, { attemptId, cause: 'turn-cancelled', now });
  const valid: ControlWorkerFinalStatusCommand = {
    ...binding,
    payload: {
      terminalData: { status: 'cancelled', stopReason: 'aborted', evidenceManifestDigests: {} },
      sequence: 8,
      acceptedAt,
      eventAcceptedAt: acceptedAt,
    },
  };
  const readNative = <T>(read: () => T) => f.owner.sqlite.transaction(read).deferred();
  const inspect = (input: ControlWorkerFinalStatusCommand) =>
    inspectNanoHostWorkerFinalSequences(f.owner, input.lineage, input.payload);
  const intake = (input: ControlWorkerFinalStatusCommand) =>
    core.sqlite
      .transaction(() =>
        readNative(() => admitNanoHostWorkerFinalInDb(core, input, f.owner.sqlite))
      )
      .immediate();
  const before = requireSchedulerExecutionAttempt(core, attemptId);
  const steps = () =>
    core.sqlite
      .prepare(
        "SELECT step_id FROM control_execution_steps WHERE execution_id=? AND step_id LIKE 'worker-final-%'"
      )
      .all(retained!.lease.grant.execution.executionId);
  const stale = await Promise.resolve()
    .then(() => intake({ ...valid, payload: { ...valid.payload, sequence: 6 } }))
    .catch((error: unknown) => error);
  expect(steps()).toEqual([]);
  expect(stale).toBeInstanceOf(WorkerFinalStatusRefusal);
  expect(stale).toMatchObject({
    code: 'worker_control_sequence_stale',
    message: 'Worker control event_append sequence is older than the latest accepted sequence: 6',
    status: 409,
  });
  expect(() => intake({ ...valid, payload: { ...valid.payload, sequence: 7 } })).toThrow(
    expect.objectContaining({ code: 'worker_control_sequence_conflict', status: 409 })
  );
  const unavailableFinal = {
    code: 'worker_control_final_evidence_unavailable',
    message: 'Core Worker final owner cannot verify the original final evidence.',
    status: 503,
  };
  expect(() =>
    core.sqlite.transaction(() => admitNanoHostWorkerFinalInDb(core, valid, f.owner.sqlite))()
  ).toThrow(expect.objectContaining(unavailableFinal));
  const { final: orphan } = workerFinalSequenceInputs(lineage, valid.payload);
  f.owner.setup((sqlite) => acceptWorkerControlSequence({ sqlite }, orphan));
  expect(() => intake(valid)).toThrow(expect.objectContaining(unavailableFinal));
  f.owner.setup((sqlite) =>
    sqlite
      .prepare("DELETE FROM worker_control_sequence_fingerprints WHERE operation = 'final_status'")
      .run()
  );
  expect(steps()).toEqual([]);
  expect(requireSchedulerExecutionAttempt(core, attemptId)).toEqual(before);
  expect(getWorkerControlAcceptedFinalStatus(f.owner, lineage)).toBeNull();

  const decision = intake(valid);
  expect(decision).toMatchObject({ kind: 'cancellation-decided', acceptedAt });
  // A Core intake survives an unknown Native settlement, but the unproved final stays held.
  expect(
    core.sqlite
      .transaction(() =>
        readNative(() => observeAcceptedNanoHostFinalInDb(core, valid, f.owner.sqlite))
      )
      .immediate()
  ).toEqual({ state: 'unknown' });
  const retry = {
    ...valid,
    payload: { ...valid.payload, acceptedAt: classifiedAt, eventAcceptedAt: classifiedAt },
  };
  expect(() => intake(retry)).toThrow(expect.objectContaining(unavailableFinal));
  expect(getWorkerControlAcceptedFinalStatus(f.owner, lineage)).toBeNull();

  const final = (input: ControlWorkerFinalStatusCommand, decision: ReturnType<typeof intake>) =>
    f.send({
      kind: 'worker-final',
      original: readRetainedNanoHostSubmission(core, attemptId),
      input,
      decision,
    });
  await expect(final(valid, decision)).resolves.toEqual({
    finalStatusDuplicate: false,
    eventDuplicate: false,
    nextFinalStatusSequence: 9,
    nextEventSequence: 9,
  });
  await f.owner.reopen();
  expect(readNative(() => inspect(retry))).toEqual({
    status: 'accepted',
    finalStatusDuplicate: true,
    eventDuplicate: true,
    nextFinalStatusSequence: 9,
    nextEventSequence: 9,
  });
  const applied = core.sqlite
    .transaction(() =>
      readNative(() => observeAcceptedNanoHostFinalInDb(core, valid, f.owner.sqlite))
    )
    .immediate();
  expect(applied).toMatchObject({ state: 'applied', receipt: { disposition: 'applied' } });
  const readBack = (command: ControlWorkerFinalStatusCommand) => {
    const reader = openCoreReadDb(root);
    try {
      return reader.sqlite
        .transaction(() =>
          readNative(() => admitNanoHostWorkerFinalInDb(reader, command, f.owner.sqlite, 'inspect'))
        )
        .deferred();
    } finally {
      reader.sqlite.close();
    }
  };
  const appliedReadback = {
    kind: 'applied' as const,
    result: {
      finalStatusDuplicate: true,
      eventDuplicate: true,
      nextFinalStatusSequence: 9,
      nextEventSequence: 9,
    },
  };
  expect(readBack(valid)).toEqual(appliedReadback);
  expect(readBack(retry)).toEqual(appliedReadback);
  expect(getWorkerControlAcceptedFinalStatus(f.owner, lineage)).toMatchObject({
    acceptedAt,
    status: 'cancelled',
  });
  expect(
    f.owner.sqlite
      .prepare(
        "SELECT sequence, accepted_at AS acceptedAt FROM worker_control_records WHERE operation='event_append' ORDER BY sequence"
      )
      .all()
  ).toEqual([
    { sequence: 7, acceptedAt },
    { sequence: 8, acceptedAt },
  ]);
});

it('claims and rolls back only the exact admitted Native Sandbox and original drain', async () => {
  const { f, core, root, now, store } = await admitOriginal(true);
  const sandboxCompatibilityKey = 'a'.repeat(64);
  f.owner.setup((sqlite) => {
    sqlite
      .prepare('UPDATE sandbox_runtime_records SET sandbox_compatibility_key=?')
      .run(sandboxCompatibilityKey);
    sqlite.prepare('UPDATE worker_backend_sessions SET backend_session_id=?').run(backendSessionId);
    sqlite.prepare("UPDATE harness_instance_records SET operation_state='settled'").run();
  });
  const target = getNanoHostRuntimeTarget(f.owner, targetId)!;
  const write: WriteNanoHostIdleSandboxLifecycle = async (input, authority) => {
    expect(await f.send({ kind: 'idle-sandbox', dataRoot: root, input, authority })).toBeNull();
  };
  const userId = ensureLocalUser(core);
  const successorWorkspaceId = testEntityId('ws', 'native-idle-drain-successor');
  const successorThreadId = testEntityId('th', 'native-idle-drain-successor');
  const successorTurnId = testEntityId('tu', 'native-idle-drain-successor');
  const successorSessionId = testEntityId('launch', 'native-idle-drain-successor');
  const successorAttemptId = testEntityId('attempt', 'native-idle-drain-successor');
  await store!.importWorkspaceSnapshot({
    workspace: {
      id: successorWorkspaceId,
      name: 'Native Drain Successor',
      kind: 'general',
      status: 'active',
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: created,
      updatedAt: created,
    },
    notebookInitialization: {
      requestId: randomUUID(),
      producer: { kind: 'user', id: userId },
      instructionReference: 'fixture:native-drain-successor',
    },
    threads: [],
    turns: [],
    knowledge: [],
    itemRevisions: [],
    artifacts: [],
    turnEvents: [],
  });
  recordWorkspaceOwnerMembership({
    coreDb: core,
    workspaceId: successorWorkspaceId,
    ownerUserId: userId,
  });
  const successorEntry = createSchedulerAdmissionEntry(core, {
    backendId: 'nanohost',
    queueEntryId: 'queue-native-idle-drain-successor',
    requestId: 'request-native-idle-drain-successor',
    requestedAgentId: 'agent-1',
    workspaceId: successorWorkspaceId,
    threadId: successorThreadId,
    turnId: successorTurnId,
    inputRef: schedulerFixtureInput(successorWorkspaceId, successorTurnId, 'Idle drain successor'),
    triggerActor: { id: userId, kind: 'user' },
    now,
  });
  expect(
    currentSchedulerAdmissionWorkspaceAuthority(core, successorEntry, 'runtime.launch', true)
  ).toBe('member');
  recordTestExecutionAttempt(core, {
    entry: successorEntry,
    attemptId: successorAttemptId,
    launchId: successorSessionId,
    inputRef,
    bindingRef: `attempt-binding:${successorAttemptId}`,
    retirementSelection: {
      version: 1,
      queueEntryId: successorEntry.queueEntryId,
      admissionHash: successorEntry.inputHash,
      workspaceId: successorWorkspaceId,
      threadId: successorThreadId,
      turnId: successorTurnId,
      launchId: successorSessionId,
      packageSnapshotId: inputRef,
      agentId: 'agent-1',
      workSlotRef: workerStorageDefaultWorkSlotRef(successorWorkspaceId, successorThreadId),
      storageChoice: null,
      credentialDeclarations: [],
      capabilityIds: [],
      harnessLoginReferenceId: null,
    },
    now,
  });
  const incoming = {
    attemptId: successorAttemptId,
    workspaceId: successorWorkspaceId,
    threadId: successorThreadId,
    turnId: successorTurnId,
    packageSnapshotId: inputRef,
    backendId: 'nanohost',
  };
  const claim = {
    sandboxRuntimeId: sandboxIncarnation,
    sandboxBindingRef: 'sandbox-binding',
    sandboxCompatibilityKey,
    runtimeTargetId: targetId,
    originPhysicalEpoch: physicalEpoch,
    physicalAbsent: false,
    timestamp: acceptedAt,
    incoming,
    bindings: [
      {
        launchId,
        harnessHandleId: 'session-binding',
        harnessInstanceId: 'harness',
        harnessBindingRef: 'harness-binding',
        harnessCompatibilityKey: 'compat',
        participantState: 'claimed' as const,
        nativeHandleDigest: null,
      },
    ],
  };
  const drain = () => [
    f.owner.sqlite
      .prepare('SELECT drain_state FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
      .pluck()
      .get(sandboxIncarnation),
    f.owner.sqlite
      .prepare('SELECT drain_state FROM harness_instance_records WHERE harness_instance_id=?')
      .pluck()
      .get('harness'),
  ];
  const submit = (snapshot = target, input = claim) =>
    claimNanoHostIdleSandboxDrain(core, input, { write, authority: { target: snapshot } });
  await expect(submit()).rejects.toThrow('changed before drain claim');
  expect(drain()).toEqual(['accepting', 'accepting']);
  closeOriginalAttempt(core, now);
  await expect(
    submit({ ...target, connectionGeneration: target.connectionGeneration + 1 })
  ).rejects.toThrow('changed before drain claim');
  f.owner.setup((sqlite) =>
    sqlite
      .prepare('UPDATE worker_backend_sessions SET launch_id=?')
      .run(testEntityId('launch', 'foreign-idle-drain-session'))
  );
  await expect(submit()).rejects.toThrow('lacks the original Core backend admission');
  expect(drain()).toEqual(['accepting', 'accepting']);
  f.owner.setup((sqlite) =>
    sqlite.prepare('UPDATE worker_backend_sessions SET launch_id=?').run(launchId)
  );
  const siblingIncarnation = testEntityId('sbxi', 'admitted-native-recovery-sibling');
  f.owner.setup((sqlite) =>
    sqlite
      .prepare(`INSERT INTO sandbox_runtime_records (
      sandbox_runtime_id,runtime_target_id,origin_physical_epoch,sandbox_binding_ref,
      sandbox_integration_binding_ref,sandbox_compatibility_key,image_digest,environment_class,
      max_open_sessions,max_harnesses,max_active_turns,lifecycle_state,health_state,drain_state,
      cleanup_state,created_at,updated_at
    ) VALUES (?,?,?,'sandbox-binding-sibling','sandbox-integration-sibling','compat-sibling','image','local',
      2,2,1,'open','ready','accepting','clean',?,?)`)
      .run(siblingIncarnation, targetId, physicalEpoch, created, created)
  );
  await submit();
  expect(drain()).toEqual(['draining', 'draining']);
  expect(
    f.owner.sqlite
      .prepare('SELECT drain_state FROM sandbox_runtime_records WHERE sandbox_runtime_id=?')
      .pluck()
      .get(siblingIncarnation)
  ).toBe('accepting');

  const restore = (snapshot = target, claimedAt = claim.timestamp) =>
    restoreNanoHostSandboxAdmissionIfSafe(
      core,
      { sandboxRuntimeId: claim.sandboxRuntimeId },
      {
        write,
        authority: {
          target: snapshot,
          rollback: { sandboxBindingRef: claim.sandboxBindingRef, claimedAt },
        },
      }
    );
  await restore(target, created);
  expect(drain()).toEqual(['draining', 'draining']);
  f.owner.setup((sqlite) =>
    sqlite.prepare("UPDATE harness_instance_records SET operation_state='unknown'").run()
  );
  await restore();
  expect(drain()).toEqual(['draining', 'draining']);
  f.owner.setup((sqlite) =>
    sqlite.prepare("UPDATE harness_instance_records SET operation_state='settled'").run()
  );
  await f.owner.reopen();
  await restore();
  expect(drain()).toEqual(['accepting', 'accepting']);

  f.owner.setup((sqlite) =>
    sqlite
      .prepare('UPDATE nanohost_runtime_targets SET connection_generation=2, physical_epoch=?')
      .run('hepoch_019af584-ffff-7abc-8123-456789abcdef')
  );
  const successor = getNanoHostRuntimeTarget(f.owner, targetId)!;
  await expect(submit(successor)).rejects.toThrow('changed before drain claim');
  await submit(successor, { ...claim, physicalAbsent: true });
  await restore(successor);
  expect(drain()).toEqual(['draining', 'draining']);
});

function closeOriginalAttempt(core: ReturnType<typeof openCoreDb>, now: () => string) {
  const closing = markSchedulerExecutionAttemptClosing(core, {
    attemptId,
    cause: 'completed',
    now,
  });
  closeSchedulerExecutionAttemptWithFence(core, {
    correlation: schedulerExecutionCorrelation(closing),
    proof: {
      terminalHandoff: true,
      output: true,
      evidence: true,
      outsideWorkspaceCollection: true,
      integrationDrain: true,
      routesRevoked: true,
    },
    fenceRef: 'fixture-idle-release',
    now,
  });
}

function attachOriginalStorage(
  f: Awaited<ReturnType<typeof admitOriginal>>['f'],
  responsibleUserId: string,
  sandboxBindingRef: string
) {
  let attached!: ReturnType<typeof activateWorkerStorageAttachment>;
  f.owner.setup((sqlite) => {
    const owner = { sqlite };
    const layout = {
      family: 'openkit-worker',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'amd64' as const, os: 'linux' as const },
      targets: [{ target: '/workspace' }],
    };
    const idle = createWorkerStorageBinding(owner, {
      deploymentId,
      runtimeTargetId: targetId,
      workspaceId,
      layout,
      now: created,
    });
    const reserved = reserveWorkerStorageAttachment(owner, {
      sandboxBindingRef,
      storageRef: idle.storageRef,
      expectedRevision: idle.revision,
      workspaceId,
      layout,
      purpose: 'work',
      goalId: null,
      taskId: null,
      threadId,
      launchId,
      responsibleUserId,
      runtimeTargetId: targetId,
      authorizeContributor: () => true,
      now: created,
    });
    attached = activateWorkerStorageAttachment(owner, {
      storageRef: reserved.storageRef,
      expectedRevision: reserved.revision,
      attachmentGeneration: reserved.attachmentGeneration,
      sandboxBindingRef,
      targets: reserved.targets.map((target) => ({ ...target, initialized: true })),
      now: created,
    });
  });
  return attached;
}

it('releases only the cleaned Sandbox attachment and exact revision on the admitted Native owner', async () => {
  const { f, core, actor } = await admitOriginal();
  const attached = attachOriginalStorage(f, actor.id, 'sandbox-binding');
  sandboxFixture(f.owner.sqlite.name)('beginStop', {
    sandboxRuntimeId: sandboxIncarnation,
    stopRequestId: 'native-storage-release',
    timestamp: acceptedAt,
  });
  const original = {
    workspaceCleanupReadbackVerified: true,
    proofKind: 'stopped_ack' as const,
    attachmentGeneration: attached.attachmentGeneration,
    cleanupProved: true,
    expectedRevision: attached.revision,
    sandboxBindingRef: 'sandbox-binding',
    storageRef: attached.storageRef,
  };
  const write: WriteNanoHostStorageRelease = (input) => f.send({ kind: 'storage-release', input });
  const release = (input = original) => releaseWorkerStorageAttachment(core, input, write);
  await expect(release({ ...original, cleanupProved: false })).rejects.toThrow(
    'cleanup is not proved'
  );
  // An absent Stop address is idempotent. V2 still requires the exact attachment.
  await expect(release({ ...original, sandboxBindingRef: 'other-sandbox' })).resolves.toEqual(
    attached
  );
  await expect(release({ ...original, expectedRevision: attached.revision - 1 })).rejects.toThrow();
  expect(getWorkerStorageBinding(f.owner, { storageRef: original.storageRef })).toEqual(attached);
  await expect(release()).resolves.toMatchObject({
    storageRef: original.storageRef,
    state: 'idle',
    revision: original.expectedRevision + 1,
    attachmentGeneration: original.attachmentGeneration,
    currentSandboxBindingRef: null,
  });
});

/** Answers the component fixture's closeout snapshot. The fixture owner has no cleanup query. */
function readFixtureCoreCloseout(
  sqlite: Parameters<typeof readNanoHostRecoveryLease>[0],
  core: Parameters<typeof readRetainedNanoHostSubmission>[0],
  attemptId: string
) {
  const original = readRetainedNanoHostSubmission(core, attemptId);
  if (!original || original.lease.attempt.phase !== 'closing' || original.lease.attempt.fenceRef)
    return null;
  const { lease } = original;
  const current = readNanoHostRecoveryLease(sqlite, lease);
  const target = getNanoHostRuntimeTarget({ sqlite }, current.session.runtimeTargetId);
  if (
    !target?.ready ||
    (target.physicalEpoch !== current.session.originPhysicalEpoch && !target.freshEmpty) ||
    !target.predecessorFenced ||
    target.deploymentId !== current.session.deploymentId
  )
    return null;
  if (
    ['physical-cleaned', 'cleaned'].includes(current.session.state)
      ? !readNanoHostPhysicalCleanupReceipt(sqlite, lease, target, (session) =>
          verifyNanoHostCleanupSubmitPlacement(core, sqlite, lease, session)
        )
      : target.physicalEpoch !== current.session.originPhysicalEpoch
  )
    return null;
  return { ...current, lease, target };
}

it.each(['accepted', 'expired', 'unavailable'] as const)(
  'handles the exact Native completion observation within the original deadline (%s)',
  async (outcome) => {
    const { f, core, retained } = await admitOriginal();
    const originalDeadline = Date.parse(retained!.lease.grant.deadline);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(originalDeadline - 30);
      let observations = 0;
      const wait = waitForWorkerControlFinalStatus(
        core,
        { attemptId, lineage: { ...lineage, requestId: null } },
        (async (queryName, params) => {
          observations += 1;
          if (
            outcome === 'unavailable' ||
            observations > 2 ||
            queryName !== 'nanohost.core-completion'
          )
            return { state: 'unavailable', owner: 'nanohost', reason: 'disabled' };
          const completionLineage = params[1];
          const lease = retained!.lease;
          const accepted =
            observations === 1 || outcome === 'expired'
              ? null
              : getWorkerControlAcceptedFinalStatus({ sqlite: f.owner.sqlite }, completionLineage);
          return {
            state: 'ready',
            value: {
              attempt: lease.attempt,
              deadline: lease.grant.deadline,
              requestId: retained!.requestId,
              accepted,
              native: readNanoHostRecoveryLease(f.owner.sqlite, lease).attempt,
            },
          };
        }) as NanoHostSnapshotRead
      ).then(
        (value) => value,
        (error: unknown) => (error as Error).message
      );
      await Promise.resolve();
      if (outcome === 'unavailable') {
        await expect(wait).resolves.toBe('NanoHost completion storage is unavailable.');
        expect(observations).toBe(1);
        return;
      }
      if (outcome === 'accepted')
        f.owner.setup((sqlite) =>
          writeWorkerControlAcceptedRecord(
            { sqlite },
            {
              acceptedAt,
              lineage: { ...lineage, requestId: null },
              operation: 'final_status',
              record: { sequence: 9, status: 'completed', stopReason: 'completed' },
              recordKey: '9',
              sequence: 9,
            }
          )
        );
      vi.setSystemTime(originalDeadline);
      if (outcome === 'accepted')
        await expect(wait).resolves.toEqual({
          acceptedAt,
          status: 'completed',
          stopReason: 'completed',
        });
      else await expect(wait).resolves.toBe('Worker lease expired before durable final status.');
      expect(observations).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('reads the exact pending private Login consumer on the admitted Native grant', async () => {
  const { core, f } = await admitOriginal();
  const context = {
    ...lineage,
    harnessHandleId: 'session-binding',
    leaseId: attemptId,
    turnSequence: 0,
    runtimeTargetId: targetId,
    physicalEpoch,
    connectionGeneration: 1,
  };
  const publish = vi.fn();
  const decide = () =>
    core.sqlite
      .transaction(() =>
        f.owner.sqlite
          .transaction(() => {
            const integration = requireHarnessLoginBinding(core, context, acceptedAt, f.owner);
            publish(integration);
            return integration;
          })
          .deferred()
      )
      .immediate();
  expect(decide()).toBe('sandbox-integration');
  expect(publish).toHaveBeenCalledExactlyOnceWith('sandbox-integration');
  expect(() =>
    requireHarnessLoginBinding(core, { ...context, connectionGeneration: 2 }, acceptedAt, f.owner)
  ).toThrow('Native Login consumer binding is unavailable.');
  const { heartbeatDeadline } = f.read().proof;
  expect(() => requireHarnessLoginBinding(core, context, heartbeatDeadline, f.owner)).toThrow(
    'Native Login consumer binding is unavailable.'
  );

  markSchedulerExecutionAttemptClosing(core, { attemptId, cause: 'turn-cancelled' });
  publish.mockClear();
  expect(() => decide()).toThrow('Native Login consumer binding is unavailable.');
  expect(publish).not.toHaveBeenCalled();
});

it('resolves App and Gateway bindings from the retained Core grant and the admitted Native proof', async () => {
  const { core, f, input, now, root } = await admitOriginal();
  expect(
    resolveAdmittedNanoHostWorkerBinding(core, f.owner.sqlite, input, acceptedAt)
  ).toMatchObject({ status: 'accepted', attempt: { attemptId } });
  expect(resolveAdmittedNanoHostFinalBinding(core, f.owner.sqlite, input, acceptedAt)).toEqual({
    status: 'accepted',
    replayOnly: false,
  });
  const heartbeat = (input: ControlWorkerHeartbeatCommand) =>
    f.send({ kind: 'pinned-heartbeat', dataRoot: root, input });
  await expect(heartbeat(heartbeatPayload())).resolves.toMatchObject({
    duplicate: false,
    nextExpectedSequence: 1,
  });
  const sequence = {
    ...binding,
    payload: {
      kind: 'sequence',
      operation: 'supply_refresh_ack',
      sequence: 0,
      fingerprint: canonicalJsonText({
        lineage,
        sequence: 0,
        refreshId: 'refresh',
        status: 'applied',
      }),
    },
  } satisfies ControlWorkerRecordCommand;
  const record = (input: ControlWorkerRecordCommand) =>
    f.send({ kind: 'pinned-record', dataRoot: root, input, observedAt: classifiedAt });
  await expect(record({ ...sequence, tokenHash: 'b'.repeat(64) })).rejects.toMatchObject({
    code: 'worker_control_unauthorized',
    status: 401,
  });
  await expect(
    record({ ...sequence, lineage: { ...lineage, requestId: 'another-request' } })
  ).rejects.toMatchObject({ code: 'worker_control_lineage_mismatch', status: 403 });
  const first = heartbeatPayload();
  const running = {
    ...first.payload.request,
    sequence: 1,
    body: { status: 'running' as const },
  };
  await expect(
    heartbeat({ ...first, payload: { acceptedAt, request: running } })
  ).resolves.toMatchObject({ duplicate: false, nextExpectedSequence: 2 });
  expect(f.read().proof.lastWorkerSequence).toBe(1);
  await expect(record(sequence)).resolves.toEqual({
    kind: 'sequence',
    duplicate: false,
    nextExpectedSequence: 1,
  });
  const readReceipts = () =>
    f.owner.sqlite
      .prepare(`SELECT record_json, accepted_at FROM worker_control_records
      WHERE operation = 'supply_refresh_ack'`)
      .all();
  expect(readReceipts()).toEqual([]);
  const receipt = {
    ...binding,
    payload: {
      kind: 'record',
      operation: 'supply_refresh_ack',
      recordKey: '0',
      sequence: 0,
      acceptedAt: classifiedAt,
      record: {
        sequence: 0,
        refreshId: 'refresh',
        status: 'applied',
        message: null,
        acknowledgedAt: classifiedAt,
      },
    },
  } satisfies ControlWorkerRecordCommand;
  await expect(record(receipt)).resolves.toEqual({ kind: 'record' });
  await f.owner.reopen();
  await expect(record(sequence)).resolves.toMatchObject({ duplicate: true });
  await expect(record(receipt)).resolves.toEqual({ kind: 'record' });
  expect(readReceipts()).toEqual([
    { record_json: JSON.stringify(receipt.payload.record), accepted_at: classifiedAt },
  ]);
  markSchedulerExecutionAttemptClosing(core, { attemptId, cause: 'turn-cancelled', now });
  await expect(record(sequence)).rejects.toMatchObject({
    code: 'worker_control_lease_not_live',
    status: 403,
  });
  expect(resolveAdmittedNanoHostWorkerBinding(core, f.owner.sqlite, input, acceptedAt)).toEqual({
    status: 'rejected',
    reason: 'attempt-not-live',
  });
  expect(resolveAdmittedNanoHostFinalBinding(core, f.owner.sqlite, input, acceptedAt)).toEqual({
    status: 'accepted',
    replayOnly: false,
    cancellationOnly: true,
  });
});

it.each(['completed', 'lost-result', 'contradictory-result', 'admitted-openings'] as const)(
  'uses the original Workspace cleanup result for the Native release receipt (%s)',
  async (outcome) => {
    const { actor, core, f, root, store: fixtureStore } = await admitOriginal(true);
    const store = fixtureStore!;
    const workspace = createTestWorkspaceDb(root, workspaceId);
    onTestFinished(() => workspace.sqlite.close());
    await expect(
      store.createThread(workspaceId, 'Original closeout', threadId)
    ).resolves.toMatchObject({ id: threadId });
    await expect(
      store.createTurn(workspaceId, threadId, 'Complete the original cleanup.', actor, null, {
        turnId,
      })
    ).resolves.toMatchObject({ id: turnId });
    const prepared = await recordTestAgentEnvironmentPackage(workspace, {
      suffix: 'native-live-closeout',
      triggerActor: actor,
      workspaceInputIds: [],
    });
    const environmentPackage = AgentEnvironmentPackageSchema.parse({
      ...prepared,
      snapshotId: inputRef,
      scope: { ...prepared.scope, workspaceId, threadId, turnId, launchId, requestId: null },
    });
    await recordAgentEnvironmentPackageSnapshot(workspace, {
      createdAt: environmentPackage.createdAt,
      environmentPackage,
    });
    const session = f.read().session;
    const intents = await prepareWorkerTurnJournalIntents(
      workspace,
      environmentPackage,
      requireSchedulerExecutionAttempt(core, attemptId),
      { backendKind: 'openshell', targetId, allocationRef: bindingRef }
    );
    for (const intent of intents) {
      await expect(
        store.writeWorkspaceExecutionJournalIntent(workspaceId, intent)
      ).resolves.toMatchObject({ state: 'intent' });
    }
    markSchedulerExecutionAttemptClosing(core, {
      attemptId,
      cause: 'turn-completed',
      now: () => classifiedAt,
    });
    const retained = readRetainedNanoHostSubmission(core, attemptId)!;
    const target = getNanoHostRuntimeTarget(f.owner, targetId)!;
    const readCleanupReceipt = () =>
      readTestEvidence(core, (sqlite) =>
        readNanoHostPhysicalCleanupReceipt(sqlite, retained.lease, target)
      );
    let admitted = outcome === 'admitted-openings' ? await openAdmittedTestNanoHost(core) : null;
    if (admitted) {
      onTestFinished(shutdownControlStoreWorkerClient);
      // The component fixture provides the original admitted submission bytes for the shared writer.
      await mutateAdmittedTestNanoHost(core, (sqlite) => {
        sqlite.prepare('ATTACH DATABASE ? AS original').run(f.owner.sqlite.name);
        sqlite.exec(`INSERT INTO nanohost_runtime_targets SELECT * FROM original.nanohost_runtime_targets;
          INSERT INTO worker_backend_sessions SELECT * FROM original.worker_backend_sessions;`);
      });
    }
    const commit = vi.fn(async (mutation: NanoHostRecoveryMutation) => {
      if (mutation.kind === 'finish-cleanup')
        expect(listWorkspaceRuntimeEvidence(workspace, workspaceId)).toContainEqual(
          expect.objectContaining({ phase: 'teardown', turnId, completedAt: classifiedAt })
        );
      if (admitted && mutation.kind !== 'retire-orphan') {
        const owner = admitted.value.owner;
        if (
          mutation.kind === 'transition' &&
          mutation.cleanupResult?.kind === 'workspace-cleaned'
        ) {
          const proof = mutation.cleanupResult;
          const journal = readExecutionJournalInvocation(workspace, proof.step);
          const base = intents[0]!;
          const otherAttempt = testEntityId('attempt', 'another-cleanup-proof');
          const substituted = {
            ...base,
            stepId: `${base.stepId}:another-cleanup-proof`,
            control: {
              ...journal.control,
              attemptId: otherAttempt,
              invocationId: `${proof.invocationId}:another-attempt`,
              outputRefs: [],
            },
            carriage: journal.carriage,
            span: { ...base.span, spanId: sha256Hex(otherAttempt).slice(0, 16) },
          };
          await store.writeWorkspaceExecutionJournalIntent(workspaceId, substituted);
          const root = readExecutionJournalRoot(workspace, proof.step.execution);
          await store.settleWorkspaceExecutionJournalStep(workspaceId, {
            ref: { execution: proof.step.execution, stepId: substituted.stepId },
            expectedExecutionRevision: root.revision,
            state: 'completed',
            span: {
              ...substituted.span,
              endTimeUnixNano: substituted.span.startTimeUnixNano,
              status: { code: 'OK' },
            },
            nextPhase: root.phase,
            terminalCause: root.terminalCause,
            exclusionRefs: root.exclusionRefs,
            outputRefs: [session.backendSessionId],
          });
          expect(
            await owner.classifyRecovery({
              ...mutation,
              cleanupResult: {
                ...proof,
                step: { ...proof.step, stepId: substituted.stepId },
                invocationId: substituted.control.invocationId,
              },
            })
          ).toMatchObject({ state: 'unavailable' });
          expect(readCleanupReceipt()).toBeNull();
          const path = workspace.sqlite.name;
          const original = `${path}.original-cleanup-proof`;
          let replaced = false;
          const post = Worker.prototype.postMessage;
          const replaceOpening = vi
            .spyOn(Worker.prototype, 'postMessage')
            .mockImplementation(function (
              this: Worker,
              ...args: Parameters<Worker['postMessage']>
            ) {
              const request = args[0]?.kind === 'core-write-command' ? args[0].command : undefined;
              if (
                request?.operation === 'nanohost-owner' &&
                request.mutation?.kind === 'recovery-classification' &&
                request.mutation.input.classification?.toState === 'physical-cleaned'
              ) {
                expect(request.mutation.input.workspaceIdentity).toBeTypeOf('string');
                renameSync(path, original);
                replaced = true;
                copyFileSync(original, path);
              }
              return post.apply(this, args);
            });
          try {
            expect(await owner.classifyRecovery(mutation)).toMatchObject({ state: 'unavailable' });
            expect(replaced).toBe(true);
          } finally {
            replaceOpening.mockRestore();
            if (replaced) {
              rmSync(path, { force: true });
              renameSync(original, path);
            }
          }
          expect(readCleanupReceipt()).toBeNull();
          const ack = await owner.classifyRecovery(mutation);
          expect(ack.state).toBe('ready');
          return {
            state: 'unavailable' as const,
            owner: 'nanohost' as const,
            reason: 'recovery-required' as const,
          };
        }
        return owner.classifyRecovery(mutation);
      }
      return {
        state: 'ready' as const,
        value: await f.send({
          kind: 'pinned-recovery',
          dataRoot: root,
          input: mutation,
        }),
      };
    });
    const cleanupSession = vi.fn(async () => {
      if (outcome === 'lost-result') throw new Error('original cleanup acknowledgement lost');
    });
    const executor = new WorkerGovernanceTurnExecutor({
      backend: { cleanupSession } as unknown as WorkerGovernanceBackend,
      coreDb: core,
      readNanoHostEnvironment: (async (queryName, params, signal) => {
        if (admitted) return admitted.value.owner.readSnapshot(queryName, params, signal);
        if (queryName === 'nanohost.backend-session') {
          const query = params as { readonly attemptId: string };
          return {
            state: 'ready',
            value: getWorkerBackendSession({ sqlite: f.owner.sqlite }, query.attemptId),
          };
        }
        if (queryName === 'nanohost.core-closeout') {
          const [closeoutAttemptId] = params as readonly [string];
          return {
            state: 'ready',
            value: readFixtureCoreCloseout(f.owner.sqlite, core, closeoutAttemptId),
          };
        }
        return f.owner.storage.owner.readSnapshot(queryName, params, signal);
      }) as NanoHostEnvironmentRead,
      commitNanoHostCloseout: commit,
      now: () => classifiedAt,
    });
    const lifecycle = {
      identity: { ...session, backendKind: 'openshell' as const },
      physicalCleanedAt: null,
      session,
      workspaceHandoffState: session.workspaceHandoffState,
    };
    const clean = () =>
      // biome-ignore lint/complexity/useLiteralKeys: Exercise the existing owner closeout entry directly.
      executor['cleanupBackendLifecycle'](store, lifecycle, workspace, environmentPackage, {
        kind: 'openshell',
        capabilities: [],
        dynamicCapabilities: [],
      });
    if (outcome === 'contradictory-result') {
      const settle = store.settleWorkspaceExecutionJournalStep.bind(store);
      vi.spyOn(store, 'settleWorkspaceExecutionJournalStep').mockImplementation(
        (id, input, consume) => settle(id, { ...input, outputRefs: ['another-backend'] }, consume)
      );
    }
    if (outcome === 'completed' || outcome === 'admitted-openings') {
      if (admitted) {
        await expect(clean()).rejects.toThrow('cleanup requires recovery');
        await shutdownControlStoreWorkerClient();
        admitted = await openAdmittedTestNanoHost(core);
        expect(readCleanupReceipt()).toMatchObject({
          observedAt: classifiedAt,
          session: { state: 'physical-cleaned' },
        });
      }
      await expect(clean()).resolves.toBeUndefined();
      expect(
        commit.mock.calls.map(([stage]) =>
          stage.kind === 'transition' ? stage.toState : stage.kind
        )
      ).toEqual(['cleanup-pending', 'physical-cleaned', 'finish-cleanup']);
      let receipt: ReturnType<typeof readNanoHostPhysicalCleanupReceipt>;
      if (admitted) {
        await shutdownControlStoreWorkerClient();
        await openAdmittedTestNanoHost(core);
        receipt = readCleanupReceipt();
      } else {
        await f.owner.reopen();
        receipt = readNanoHostPhysicalCleanupReceipt(f.owner.sqlite, retained.lease, target);
      }
      expect(receipt).toMatchObject({
        grant: retained.lease.grant,
        session: { state: 'cleaned', backendSessionId: session.backendSessionId },
        observedAt: classifiedAt,
      });
    } else {
      await expect(clean()).rejects.toThrow(
        outcome === 'lost-result'
          ? 'original cleanup acknowledgement lost'
          : 'cleanup requires recovery'
      );
      expect(readNanoHostPhysicalCleanupReceipt(f.owner.sqlite, retained.lease, target)).toBeNull();
      await expect(clean()).rejects.toThrow('cleanup requires recovery');
    }
    expect(cleanupSession).toHaveBeenCalledExactlyOnceWith(lifecycle.identity);
    expect(
      commit.mock.calls.every(
        ([mutation]) => canonicalJsonText(mutation.lease) === canonicalJsonText(retained.lease)
      )
    ).toBe(true);
  }
);

it.each([
  ['keeps a prior overlapping preparation ahead of the original cleanup claim', 'sibling-first'],
] as const)('%s', async (_title, cut) => {
  const f = await fixture('queued');
  setCleanupBackendId(f);
  f.owner.setup((sqlite) =>
    sqlite
      .prepare(
        `UPDATE worker_backend_sessions SET state='materializing', workspace_handoff_state='pending' WHERE attempt_id=?`
      )
      .run(attemptId)
  );
  f.owner.setup((sqlite) => {
    const target = getNanoHostRuntimeTarget({ sqlite }, targetId)!;
    const placement = {
      schemaVersion: 1,
      dbGeneration: 1,
      sandboxId: sandboxIncarnation,
      incarnationId: sandboxIncarnation,
      attachment: { kind: 'compute-only' },
      hostId: target.identityId,
      hostStoreId: target.receiptStoreId,
      deploymentId,
      targetId,
      originalEpoch: physicalEpoch,
    };
    expect(
      sqlite
        .prepare(
          'UPDATE worker_backend_sessions SET original_placement_json = ? WHERE attempt_id = ?'
        )
        .run(JSON.stringify(placement), attemptId).changes
    ).toBe(1);
  });
  const root = mkdtempSync(join(tmpdir(), 'openkit-unused-preparation-'));
  const core = openCoreDb(root);
  onTestFinished(() => disposeTestStore(root, core));
  applyMigrations(core);
  const userId = ensureLocalUser(core);
  const actor = { kind: 'user' as const, id: userId };
  const store = new FsStore({ dataRoot: root });
  await store.importWorkspaceSnapshot({
    workspace: {
      id: workspaceId,
      name: 'Unused preparation',
      kind: 'general',
      status: 'active',
      counts: { threadCount: 0, artifactCount: 0, knowledgeEntryCount: 0 },
      createdAt: created,
      updatedAt: created,
    },
    notebookInitialization: {
      requestId: randomUUID(),
      producer: actor,
      instructionReference: 'fixture:unused-preparation',
    },
    threads: [],
    turns: [],
    knowledge: [],
    itemRevisions: [],
    artifacts: [],
    turnEvents: [],
  });
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: userId });
  await store.createThread(workspaceId, 'Original preparation', threadId);
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    'Prepare the original binding.',
    actor,
    null,
    { turnId }
  );
  expect(turn.id).toBe(turnId);
  const workspace = createTestWorkspaceDb(root, workspaceId);
  onTestFinished(() => workspace.sqlite.close());
  const pkg = await recordTestAgentEnvironmentPackage(workspace, {
    suffix: 'unused-prepare',
    triggerActor: actor,
    workspaceInputIds: [],
  });
  const environmentPackage = AgentEnvironmentPackageSchema.parse({
    ...pkg,
    snapshotId: inputRef,
    runtime: {
      ...pkg.runtime,
      image: { kind: 'reference', ref: 'registry.example/worker', pullPolicy: 'if-not-present' },
    },
    scope: { ...pkg.scope, workspaceId, threadId, turnId, launchId, requestId: null },
  });
  await recordAgentEnvironmentPackageSnapshot(workspace, {
    createdAt: created,
    environmentPackage,
  });
  const entry = createSchedulerAdmissionEntry(core, {
    queueEntryId: 'unused-preparation-queue',
    backendId: 'nanohost',
    triggerActor: actor,
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Prepare the original binding.'),
    requestedAgentId: environmentPackage.agent.agentId,
  });
  const now = () => classifiedAt;
  createSchedulerExecutionAttempt(core, { entry, attemptId, preparationInput: {}, now });
  bindSchedulerExecutionAttemptSession(core, { attemptId, launchId, now });
  finalizeSchedulerExecutionAttemptInput(core, { attemptId, inputRef, bindingRef, now });
  const admitted = await openAdmittedTestNanoHost(core);
  onTestFinished(shutdownControlStoreWorkerClient);
  await mutateAdmittedTestNanoHost(core, (sqlite) => {
    sqlite.prepare('ATTACH DATABASE ? AS original').run(f.owner.sqlite.name);
    sqlite.exec(`INSERT INTO nanohost_runtime_targets SELECT * FROM original.nanohost_runtime_targets;
      INSERT INTO worker_backend_sessions SELECT * FROM original.worker_backend_sessions;`);
  });
  const owner = admitted.value.owner;
  const closed = core.sqlite
    .transaction(() =>
      closeNanoHostFailedStartInDb(
        core,
        {
          attemptId,
          launchId,
          bindingRef,
          inputRef,
          queueEntryId: entry.queueEntryId,
          observedAt: classifiedAt,
        },
        (original) => {
          const anchor = owner.read(
            (sqlite) => readNanoHostCleanupOnly(sqlite, original)?.session.state
          );
          return anchor.state === 'ready' && anchor.value === 'materializing';
        }
      )
    )
    .immediate();
  const before = () => owner.read((sqlite) => readNanoHostCleanupOnly(sqlite, closed));
  const first = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const frames: string[] = [];
  const dispatch = vi.fn<BootNanoHostCleanupOwners['cleanupClaimedBackendSession']>(
    async (_identity, carriage) => {
      const state = before();
      if (state.state !== 'ready' || !state.value?.proof?.occurrence)
        throw new Error('Unused preparation claim is missing.');
      const { deleteRequestId } = state.value.proof.occurrence;
      expect(state.value.session.state).toBe('cleanup-pending');
      ready.resolve();
      await first.promise;
      carriage.assertCurrent();
      carriage.admit({ kind: 'sandbox.delete', requestId: deleteRequestId });
      frames.push(deleteRequestId);
      if (cut === 'reopen')
        throw new Error('Original preparation cleanup result did not reach Core.');
      return { kind: 'deleted', requestId: deleteRequestId };
    }
  );
  const cleanup = () =>
    cleanupNanoHostPreparation(
      core,
      {
        read: owner.read,
        commitCleanupOnly: owner.commitCleanupOnly,
        writeStorageTransition: owner.workerStorageBinding,
      },
      closed,
      () => 'sandbox.delete',
      dispatch,
      now
    );
  expect(readRetainedNanoHostSubmission(core, attemptId)).toBeNull();
  const prepareSibling = async () => {
    await store.completeTurn(
      turnId,
      { status: 'failed', completedAt: classifiedAt },
      { stopReason: 'error' }
    );
    const siblingTurnId = testEntityId('tu', 'competing-unused-preparation');
    await store.createTurn(workspaceId, threadId, 'Later attempt', actor, null, {
      turnId: siblingTurnId,
    });
    return () => {
      const siblingEntry = createSchedulerAdmissionEntry(core, {
        queueEntryId: 'competing-preparation-queue',
        backendId: 'nanohost',
        triggerActor: actor,
        workspaceId,
        threadId,
        turnId: siblingTurnId,
        inputRef: schedulerFixtureInput(workspaceId, siblingTurnId, 'Later attempt'),
        requestedAgentId: environmentPackage.agent.agentId,
      });
      const sibling = createSchedulerExecutionAttempt(core, {
        entry: siblingEntry,
        preparationInput: {},
        now,
      });
      return bindSchedulerExecutionAttemptSession(core, {
        attemptId: sibling.attemptId,
        launchId,
        now,
      });
    };
  };
  if (cut === 'sibling-first') {
    const bindSibling = await prepareSibling();
    const original = before();
    const pause = arm((s) =>
      s.pauseWorkerAt('before-dequeue', {
        databaseKey: `server-owner:${serverStoragePath(root, 'nanohost')}`,
        operation: 'nanohost-owner',
      })
    );
    const pending = observe(cleanup());
    let bound: ReturnType<typeof bindSibling>;
    try {
      await within(
        Promise.race([
          pause.reached,
          pending.then((outcome) => {
            if (!outcome.ok) throw outcome.error;
            throw new Error('Cleanup completed before the pause.');
          }),
        ])
      );
      bound = bindSibling();
    } finally {
      pause.release();
      pause.disarm();
    }
    expect(await within(pending)).toMatchObject({
      ok: false,
      error: expect.any(ControlProductPreconditionError),
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(before()).toEqual(original);
    await expect(cleanup()).rejects.toThrow(ControlProductPreconditionError);
    expect(dispatch).not.toHaveBeenCalled();
    expect(before()).toEqual(original);
    expect(original).toMatchObject({
      state: 'ready',
      value: { session: { state: 'materializing', physicalCleanedAt: null }, proof: null },
    });
    expect(requireSchedulerExecutionAttempt(core, bound.attemptId)).toEqual(bound);
    return;
  }
  const winner = cleanup();
  try {
    await Promise.race([
      ready.promise,
      winner.then(() => {
        throw new Error('First cleanup never entered.');
      }),
    ]);
    await expect(cleanup()).rejects.toThrow();
    expect(frames).toEqual([]);
    if (cut === 'duplicate') {
      const pending = before();
      await expect(owner.firstSubmission({ attemptId, observedAt: classifiedAt })).rejects.toThrow(
        'Execution authority was revoked before the operation.'
      );
      expect(readRetainedNanoHostSubmission(core, attemptId)).toBeNull();
      expect(before()).toEqual(pending);
      expect(frames).toEqual([]);
    }
    if (cut === 'sibling') {
      const bound = (await prepareSibling())();
      first.resolve();
      await expect(winner).rejects.toThrow();
      expect(frames).toEqual([]);
      expect(requireSchedulerExecutionAttempt(core, bound.attemptId)).toEqual(bound);
      expect(before()).toMatchObject({
        state: 'ready',
        value: { session: { state: 'cleanup-pending', physicalCleanedAt: null } },
      });
      return;
    }
  } finally {
    first.resolve();
  }
  if (cut === 'reopen') {
    await expect(winner).rejects.toThrow('Original preparation cleanup result did not reach Core.');
    expect(before()).toMatchObject({
      state: 'ready',
      value: { session: { state: 'cleanup-failed', physicalCleanedAt: null } },
    });
    expect(frames).toHaveLength(1);
    await shutdownControlStoreWorkerClient();
    const reopened = await openAdmittedTestNanoHost(core);
    const reopenedOwner = reopened.value.owner;
    const scope = nativeProductScope(root, { kind: 'workspace', workspaceId });
    await getControlStoreWorkerClient().open({
      database: `workspace:${scope.path}`,
      path: scope.path,
      dataRoot: root,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    const original = reopenedOwner.read((sqlite) => readNanoHostCleanupOnly(sqlite, closed));
    if (original.state !== 'ready' || !original.value?.proof?.occurrence)
      throw new Error('Reopened preparation lacks its original claim.');
    const occurrence = original.value.proof.occurrence;
    const register = vi.fn<BootNanoHostCleanupOwners['restoreClaimedCleanupResult']>(
      async (session, pin, accept) => {
        expect(session).toEqual(original.value!.session);
        expect(pin).toEqual(occurrence);
        await expect(accept({ kind: 'deleted', requestId: 'another-request' })).rejects.toThrow();
        expect(reopenedOwner.read((sqlite) => readNanoHostCleanupOnly(sqlite, closed))).toEqual(
          original
        );
        await accept({ kind: 'deleted', requestId: occurrence.deleteRequestId });
      }
    );
    const physical = vi.fn();
    const boot = bindBootNanoHostAttemptRecovery(
      reopenedOwner,
      { coreDb: core, reconcileAcceptedFinalStatus: vi.fn() },
      {
        isTurnExecutionActive: () => false,
        cleanupClaimedBackendSession: physical,
        restoreClaimedCleanupResult: register,
        inspectIdleCleanup: vi.fn(),
        commitPhysicalTransition: vi.fn(),
        commitOrphanAudit: vi.fn(),
        commitOrphanRetirement: vi.fn(),
      }
    );
    const runtime = createConfiguredWorkerLifecycleRuntime({
      coreDb: core,
      env: {},
      store,
      nanoHostRecovery: { owner: { state: 'ready', value: reopenedOwner } },
    });
    onTestFinished(() => runtime.executionReconciler.stop());
    const input = {
      admittedNanoHostRecovery: { state: 'ready', value: boot },
      executionBackend: (runtime.turnExecutor as WorkerGovernanceTurnExecutor).executionBackend,
      now,
      projectRecoveredTurn: vi.fn(),
      reconcileExecutions: vi.fn(),
      cleanupPreparation: runtime.cleanupPreparation!,
      cleanupBackendSession: physical,
      prepareBackendCleanup: () => false,
      restoreBackendSession: vi.fn(),
    } as const;
    const startup = await classifyNanoHostAttemptsAfterRestart(core, input);
    await register.mock.results[0]?.value;
    expect(startup).toEqual({ failedAttemptIds: [] });
    expect(register).toHaveBeenCalledOnce();
    expect(reopenedOwner.read((sqlite) => readNanoHostCleanupOnly(sqlite, closed))).toMatchObject({
      state: 'ready',
      value: {
        session: { state: 'physical-cleaned', physicalCleanedAt: classifiedAt },
        proof: { occurrence, physicalCleanup: { observedAt: classifiedAt } },
      },
    });
    await runNanoHostAttemptRecoveryMaintenance(core, { ...input, now: () => deadline });
    await runNanoHostAttemptRecoveryMaintenance(core, { ...input, now: () => deadline });
    expect(reopenedOwner.read((sqlite) => readNanoHostCleanupOnly(sqlite, closed))).toMatchObject({
      state: 'ready',
      value: {
        session: { state: 'cleaned', workspaceHandoffState: 'complete' },
        proof: { occurrence, physicalCleanup: { observedAt: classifiedAt } },
      },
    });
    expect(listWorkspaceRuntimeEvidence(workspace, workspaceId)).toEqual([
      expect.objectContaining({ phase: 'teardown', completedAt: classifiedAt }),
    ]);
    expect(physical).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(requireSchedulerExecutionAttempt(core, attemptId)).toEqual(closed);
    return;
  }
  await expect(winner).resolves.toMatchObject({
    state: 'physical-cleaned',
    physicalCleanedAt: classifiedAt,
  });
  const readback = before();
  expect(readback).toMatchObject({
    state: 'ready',
    value: { proof: { physicalCleanup: { observedAt: classifiedAt } } },
  });
  expect(frames).toHaveLength(1);
  await expect(cleanup()).resolves.toMatchObject({
    state: 'physical-cleaned',
    physicalCleanedAt: classifiedAt,
  });
  expect(frames).toHaveLength(1);
  expect(requireSchedulerExecutionAttempt(core, attemptId)).toEqual(closed);
});

it('compares the current Core Scheduler rows before purging the exact Native association', async () => {
  const f = await fixture();
  const root = mkdtempSync(join(tmpdir(), 'openkit-m2-purge-'));
  const core = openCoreDb(root);
  onTestFinished(() => disposeTestStore(root, core));
  applyMigrations(core);
  const userId = ensureLocalUser(core);
  recordWorkspaceOwnerMembership({
    coreDb: core,
    workspaceId,
    ownerUserId: userId,
    now: new Date(created),
  });
  let storageRef = '';
  f.owner.setup((sqlite) => {
    storageRef = createWorkerStorageBinding(
      { sqlite },
      {
        deploymentId,
        runtimeTargetId: targetId,
        workspaceId,
        now: created,
        layout: {
          family: 'openkit-worker',
          version: '1',
          uid: 1000,
          gid: 1000,
          workingDirectory: '/workspace',
          platform: { architecture: 'amd64', os: 'linux' },
          targets: [{ target: '/workspace' }],
        },
      }
    ).storageRef;
  });
  const idle = getWorkerStorageBinding(f.owner, { storageRef })!;
  const earlier = workerStorageSchedulerRows(core, storageRef, workspaceId);
  expect(earlier).toEqual([]);
  const mark = () =>
    f.send({
      kind: 'storage-purge',
      dataRoot: root,
      input: {
        kind: 'purge-pending',
        storageRef,
        expectedRevision: idle.revision,
        schedulerRows: earlier,
        now: created,
      },
    });
  const entry = createSchedulerAdmissionEntry(core, {
    queueEntryId: 'after-purge-absence',
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: userId },
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(workspaceId, turnId, 'Retain the exact Worker storage.'),
    requestedAgentId: 'agent_worker',
    workerStorageChoice: {
      kind: 'selected',
      expectedRevision: idle.revision,
      storageRef,
      purpose: 'work',
      goalId: null,
      taskId: null,
    },
  });
  expect(workerStorageSchedulerRows(core, storageRef, workspaceId)).toHaveLength(1);
  await expect(mark()).rejects.toMatchObject({ code: 'purge_blocked' });
  expect(getWorkerStorageBinding(f.owner, { storageRef })).toEqual(idle);
  core.sqlite
    .prepare('DELETE FROM scheduler_admission_entries WHERE queue_entry_id = ?')
    .run(entry.queueEntryId);
  await expect(mark()).resolves.toMatchObject({
    state: 'purge-pending',
    revision: idle.revision + 1,
  });
  await f.send({
    kind: 'storage-purge',
    dataRoot: root,
    input: {
      kind: 'purge-settle',
      storageRef,
      expectedRevision: idle.revision + 1,
      outcome: 'unknown',
      now: classifiedAt,
    },
  });
  await f.owner.reopen();
  expect(getWorkerStorageBinding(f.owner, { storageRef })).toMatchObject({
    state: 'unknown',
    revision: idle.revision + 2,
  });
});

it.each([
  [
    'retries the exact terminal release after Workspace ACK and admits only the qualified next Turn',
    false,
  ],
  ['returns the same real backend fence before and after reconnect, then releases Core once', true],
] as const)('%s', async (_title, useRealBackend) => {
  const { actor, core, f, root, store: fixtureStore, retained } = await admitOriginal(true);
  const store = fixtureStore!;
  const workspace = createTestWorkspaceDb(root, workspaceId);
  onTestFinished(() => workspace.sqlite.close());
  await store.createThread(workspaceId, 'Terminal release', threadId);
  const turn = await store.createTurn(workspaceId, threadId, 'Original Turn', actor, null, {
    turnId,
  });
  const prepared = await recordTestAgentEnvironmentPackage(workspace, {
    suffix: 'native-terminal-release',
    triggerActor: actor,
    workspaceInputIds: [],
  });
  const pkg = AgentEnvironmentPackageSchema.parse({
    ...prepared,
    snapshotId: inputRef,
    scope: { ...prepared.scope, workspaceId, threadId, turnId, launchId, requestId: null },
  });
  await recordAgentEnvironmentPackageSnapshot(workspace, {
    createdAt: pkg.createdAt,
    environmentPackage: pkg,
  });
  const [materialize, terminal, release] = await prepareWorkerTurnJournalIntents(
    workspace,
    pkg,
    retained!.lease.attempt,
    { backendKind: 'openshell', targetId, allocationRef: bindingRef }
  );
  for (const intent of [materialize!, terminal!, release!])
    await store.writeWorkspaceExecutionJournalIntent(workspaceId, intent);
  await endWorkerTurnJournalStep(store, workspace, materialize!, 'completed');
  const collect = async (operation: string) => {
    const intent = await beginWorkerTurnJournalStep(store, workspace, turnId, 'collect', {
      operation,
      requestId: turnId,
      sequence: null,
      bindingRef,
    });
    await endWorkerTurnJournalStep(store, workspace, intent, 'completed');
    return intent;
  };
  const evidence = await collect('worker.collect.transcript');
  const collection = await collect('worker.collect.capture');
  const output = await collect('worker.collect.publication');
  const consumeKey = {
    harnessBindingRef: 'harness-binding',
    operationId: f.input.command.operationId,
    sequence: f.input.command.sequence,
    resultFingerprint: 'd'.repeat(64),
  };
  const consume: ExecutionJournalIntent = {
    ...materialize!,
    stepId: 'release-consume',
    carriage: {
      operation: 'turn.start',
      requestId: consumeKey.operationId,
      sequence: consumeKey.sequence,
      bindingRef: consumeKey.harnessBindingRef,
    },
    control: {
      ...materialize!.control,
      kind: 'consume-receipt',
      invocationId: 'release-consume',
      inputRefs: [consumeKey.resultFingerprint],
    },
    span: { ...materialize!.span, spanId: 'd'.repeat(16) },
  };
  await store.writeWorkspaceExecutionJournalIntent(workspaceId, consume);
  const execution = release!.execution.ref;
  core.sqlite.transaction(() =>
    recordCoreHarnessConsumption(
      core,
      consumeKey,
      JSON.stringify({
        workspaceId,
        turnId,
        executionId: execution.executionId,
        stepId: consume.stepId,
      }),
      acceptedAt
    )
  )();
  await endWorkerTurnJournalStep(store, workspace, consume, 'completed', [
    consumeKey.resultFingerprint,
  ]);

  const { grant } = retained!.lease;
  const finalInput: ControlWorkerFinalStatusCommand = {
    ...binding,
    payload: {
      terminalData: { status: 'completed', stopReason: 'end_turn', evidenceManifestDigests: {} },
      sequence: 2,
      acceptedAt,
      eventAcceptedAt: acceptedAt,
    },
  };
  const finalDecision = core.sqlite.transaction(() =>
    f.owner.sqlite
      .transaction(() => admitNanoHostWorkerFinalInDb(core, finalInput, f.owner.sqlite))
      .deferred()
  )();
  await f.send({
    kind: 'worker-final',
    original: readRetainedNanoHostSubmission(core, attemptId)!,
    input: finalInput,
    decision: finalDecision,
  });
  expect(
    core.sqlite.transaction(() =>
      observeAcceptedNanoHostFinalInDb(core, finalInput, f.owner.sqlite)
    )()
  ).toMatchObject({ state: 'applied' });
  const closing = readRetainedNanoHostSubmission(core, attemptId)!.lease;
  let target = getNanoHostRuntimeTarget(f.owner, targetId)!;
  const cleanedAt = new Date().toISOString();
  const originalFence = `worker-backend:${attemptId}:${cleanedAt}`;
  const coveredScopeRefs = [...readExecutionJournalRoot(core, grant.execution).exclusionRefs];
  const backendRelease = vi.fn(
    async (input: Parameters<WorkerGovernanceBackend['release']>[0]) => ({
      ...input,
      state: 'released' as const,
      fenceRef: originalFence,
    })
  );
  const descriptor = (intent: ExecutionJournalIntent) => {
    const ref = { execution, stepId: intent.stepId };
    return nanoHostTerminalReleaseWorkspaceStep(
      readExecutionJournalEndedStep(workspace, ref),
      readExecutionJournalInvocation(workspace, ref).carriage
    );
  };
  const decide = (originalAttemptId: string, fenceRef: string) => {
    expect(originalAttemptId).toBe(attemptId);
    expect(fenceRef).toBe(originalFence);
    expect(readExecutionJournalRoot(workspace, execution)).toMatchObject({ phase: 'closed' });
    const input = {
      attemptId: originalAttemptId,
      fenceRef,
      target: {
        targetId: target.targetId,
        identityId: target.identityId,
        deploymentId: target.deploymentId,
        connectionGeneration: target.connectionGeneration,
        physicalEpoch,
      },
      workspaceExecutionId: execution.executionId,
      coveredScopeRefs,
      workspaceSteps: {
        terminal: descriptor(terminal!),
        output: descriptor(output),
        evidence: descriptor(evidence),
        collection: descriptor(collection),
        consume: descriptor(consume),
        release: descriptor(release!),
      },
    };
    const result = core.sqlite
      .transaction(() =>
        releaseCoreNanoHostTerminalInDb(core, input, {
          workspace,
          native: f.owner.sqlite,
          verifyDrainAndRevocation: (original) =>
            verifyNanoHostTerminalDrainAndRevocation(f.owner.sqlite, original),
        })
      )
      .immediate();
    if (result.state !== 'settled')
      throw new Error(`Exact Native terminal release is held (${result.state}).`);
    expect(inspectCoreNanoHostTerminalRelease(core, input)).toEqual(result);
  };
  const releaseTerminalScopes = vi.fn(async (id: string, fence: string) => decide(id, fence));
  const executor = new WorkerGovernanceTurnExecutor({
    backend: {
      release: backendRelease,
      cleanupSession: async () => {},
    } as unknown as WorkerGovernanceBackend,
    coreDb: core,
    readNanoHostEnvironment: (async (queryName, params, signal) => {
      if (queryName === 'nanohost.backend-session') {
        const query = params as { readonly attemptId: string };
        return {
          state: 'ready',
          value: getWorkerBackendSession({ sqlite: f.owner.sqlite }, query.attemptId),
        };
      }
      if (queryName === 'nanohost.core-closeout') {
        const [closeoutAttemptId] = params as readonly [string];
        return {
          state: 'ready',
          value: readFixtureCoreCloseout(f.owner.sqlite, core, closeoutAttemptId),
        };
      }
      return f.owner.storage.owner.readSnapshot(queryName, params, signal);
    }) as NanoHostEnvironmentRead,
    releaseTerminalScopes,
    commitNanoHostCloseout: async (mutation) => ({
      state: 'ready',
      value: await f.send({ kind: 'pinned-recovery', dataRoot: root, input: mutation }),
    }),
    now: () => cleanedAt,
  });
  const { session } = readNanoHostRecoveryLease(f.owner.sqlite, closing);
  // biome-ignore lint/complexity/useLiteralKeys: Exercise the original cleanup and Workspace evidence writer.
  await executor['cleanupBackendLifecycle'](
    store,
    {
      identity: { ...session, backendKind: 'openshell' },
      physicalCleanedAt: null,
      session,
      workspaceHandoffState: session.workspaceHandoffState,
    },
    workspace,
    pkg,
    { kind: 'openshell', capabilities: [], dynamicCapabilities: [] }
  );
  const run = {
    incarnationId: sandboxIncarnation,
    harnessId: 'harness',
    handleId: 'session-binding',
    sequence: 1,
    timestamp: created,
  };
  sandboxFixture(f.owner.sqlite.name)('terminal', {
    start: {
      ...run,
      originalKey: operationId,
      result: { operation: 'turn.start', attemptId, turnId },
    },
    end: {
      ...run,
      sequence: 2,
      originalKey: 'terminal-inspect',
      result: { operation: 'session.inspect', state: 'open', cleanupState: 'clean' },
    },
  });
  // biome-ignore lint/complexity/useLiteralKeys: Exercise the original product terminal publication.
  await executor['completeTurn'](store, turn, null, 'completed', attemptId);
  expect(store.getTurnById(turnId).status).toBe('completed');
  const successorTurn = testEntityId('tu', 'native-release-successor');
  const nextEntry = createSchedulerAdmissionEntry(core, {
    backendId: 'nanohost',
    queueEntryId: 'native-release-successor',
    workspaceId,
    threadId,
    turnId: successorTurn,
    inputRef: schedulerFixtureInput(workspaceId, successorTurn, 'Next Turn'),
    triggerActor: actor,
    requestedAgentId: pkg.agent.agentId,
  });
  const place = () =>
    createSchedulerExecutionAttempt(core, { entry: nextEntry, preparationInput: {} });
  const close = () =>
    // biome-ignore lint/complexity/useLiteralKeys: The live and restart owner share this closeout entry.
    executor['releaseTerminalAttempt'](store, attemptId, pkg);
  expect(place).toThrow('Execution placement has an unresolved writer.');
  if (useRealBackend) {
    f.owner.setup((sqlite) =>
      sqlite.prepare("UPDATE harness_handles SET cleanup_state='clean'").run()
    );
    const runtime = createConfiguredWorkerLifecycleRuntime({
      coreDb: core,
      env: {},
      store,
      nanoHostRecovery: {
        owner: { state: 'ready', value: f.owner.storage.owner },
        releaseTerminalScopes,
      },
    });
    onTestFinished(() => runtime.executionReconciler.stop());
    const configured = runtime.turnExecutor as WorkerGovernanceTurnExecutor;
    const request = {
      ...schedulerExecutionCorrelation(requireSchedulerExecutionAttempt(core, attemptId)),
      proof: {
        terminalHandoff: true,
        output: true,
        evidence: true,
        outsideWorkspaceCollection: true,
        integrationDrain: true,
        routesRevoked: true,
      },
    };
    const original = await configured.executionBackend.release(request);
    expect(original).toMatchObject({ state: 'released', fenceRef: originalFence });
    expect(requireSchedulerExecutionAttempt(core, attemptId).phase).toBe('closing');
    expect(releaseTerminalScopes).not.toHaveBeenCalled();
    const nextGeneration = target.connectionGeneration + 1;
    await f.owner.transition({ ...f.target, kind: 'allocate', observedAt: cleanedAt });
    await f.owner.transition({
      ...f.target,
      kind: 'ready',
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      observedAt: cleanedAt,
      connectionGeneration: nextGeneration,
      physicalEpoch,
      ready: true,
      freshEmpty: true,
      predecessorFenced: true,
    });
    await f.owner.reopen();
    target = getNanoHostRuntimeTarget(f.owner, targetId)!;
    expect(target).toMatchObject({ connectionGeneration: nextGeneration, physicalEpoch });
    await expect(configured.executionBackend.release(request)).resolves.toEqual(original);
    expect(place).toThrow('Execution placement has an unresolved writer.');
    await expect(
      // biome-ignore lint/complexity/useLiteralKeys: Exercise the production terminal closeout path.
      configured['releaseTerminalAttempt'](store, attemptId, pkg)
    ).resolves.toBeUndefined();
    expect(releaseTerminalScopes).toHaveBeenCalledExactlyOnceWith(attemptId, originalFence);
    expect(requireSchedulerExecutionAttempt(core, attemptId)).toMatchObject({
      phase: 'closed',
      fenceRef: originalFence,
    });
    expect(place()).toMatchObject({ turnId: successorTurn, phase: 'open' });
    return;
  }
  await expect(close()).rejects.toThrow('Exact Native terminal release is held (unknown).');
  expect(releaseTerminalScopes).toHaveBeenCalledExactlyOnceWith(attemptId, originalFence);
  expect(requireSchedulerExecutionAttempt(core, attemptId)).toMatchObject({
    phase: 'closed',
    fenceRef: originalFence,
  });
  expect(place).toThrow('Execution placement has an unresolved writer.');
  f.owner.setup((sqlite) =>
    sqlite.prepare("UPDATE harness_handles SET cleanup_state='clean'").run()
  );
  await f.owner.reopen();
  const original = readRetainedNanoHostSubmission(core, attemptId)!.lease;
  const verify = () => verifyNanoHostTerminalDrainAndRevocation(f.owner.sqlite, original);
  expect(verify()).toBe(true);
  expect(
    verifyNanoHostTerminalDrainAndRevocation(f.owner.sqlite, {
      ...original,
      attempt: { ...original.attempt, phase: 'closing' },
    })
  ).toBe(false);
  // A late occupancy contradiction must invalidate the read without altering prior cleanup.
  const occupy = (occupied: number) =>
    f.owner.setup((sqlite) => {
      const changed = sqlite
        .prepare(`UPDATE sandbox_participants SET turn_occupied=?
      WHERE workspace_id=? AND db_generation=1 AND sandbox_incarnation=? AND participant_id=?
        AND run_occurrence_id=? AND attempt_id=? AND turn_id=?`)
        .run(
          occupied,
          workspaceId,
          sandboxIncarnation,
          testEntityId('sp', attemptId),
          attemptId,
          attemptId,
          turnId
        );
      expect(changed.changes).toBe(1);
    });
  occupy(1);
  expect(verify()).toBe(false);
  occupy(0);
  expect(verify()).toBe(true);
  // The original receipt stays at generation 1 when the same peer reconnects before the retry.
  const physicalReceipt = readNanoHostRecoveryLease(f.owner.sqlite, original).proof.physicalCleanup;
  expect(physicalReceipt).toMatchObject({ connectionGeneration: target.connectionGeneration });
  f.owner.setup((sqlite) =>
    sqlite
      .prepare(
        'UPDATE nanohost_runtime_targets SET connection_generation = connection_generation + 1'
      )
      .run()
  );
  target = getNanoHostRuntimeTarget(f.owner, targetId)!;
  await expect(close()).resolves.toBeUndefined();
  expect(readNanoHostRecoveryLease(f.owner.sqlite, original).proof.physicalCleanup).toEqual(
    physicalReceipt
  );
  expect(place()).toMatchObject({ turnId: successorTurn, phase: 'open' });
  await expect(close()).resolves.toBeUndefined();
  expect(backendRelease).toHaveBeenCalledTimes(1);
  expect(releaseTerminalScopes.mock.calls).toEqual([
    [attemptId, originalFence],
    [attemptId, originalFence],
    [attemptId, originalFence],
  ]);
  expect(resolveAdmittedNanoHostWorkerBinding(core, f.owner.sqlite, binding)).toEqual({
    status: 'rejected',
    reason: 'attempt-not-live',
  });
});
