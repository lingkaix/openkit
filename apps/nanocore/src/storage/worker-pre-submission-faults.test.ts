import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  WorkspaceDataSourceCatalogSchema,
} from '@openkit/config-schema';
import type { HostObjectStatus } from '@openkit/protocol';
import { buildWorkerCanonicalTerminalEventRecord } from '@openkit/worker-protocol';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import * as operationAuthorizer from '../auth/operation-authorizer.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  createRuntimeConfigManager,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { requireAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import type { ResolveAgentEnvironmentPackageInput } from '../runtime/agent-environment.js';
import * as attempts from '../runtime/execution-attempt-records.js';
import {
  bindSchedulerExecutionAttemptSession,
  createSchedulerExecutionAttempt as createSchedulerExecutionAttemptAsync,
  finalizeSchedulerExecutionAttemptInput,
  markSchedulerExecutionAttemptClosing,
} from '../runtime/execution-attempts.js';
import {
  readExecutionJournalInvocation,
  readExecutionJournalRoot,
} from '../runtime/execution-journal.js';
import { nanoHostStartupDeadline } from '../runtime/nanohost-attempt-clocks.js';
import { getNanoHostRuntimeTarget } from '../runtime/nanohost-runtime-target-records.js';
import { createNanoHostSessionDispatch } from '../runtime/nanohost-session-dispatch.js';
import { admitCoreScheduler } from '../runtime/scheduler-admission-operations.js';
import { stageSchedulerStartInput } from '../runtime/scheduler-input-staging.js';
import { createConfiguredWorkerLifecycleRuntime } from '../runtime/turn-executor-factory.js';
import { readNanoHostWorkerLease } from '../runtime/worker-backend-session-records.js';
import { WorkerControlGateway } from '../runtime/worker-control-gateway.js';
import {
  type WorkerGovernanceBackend,
  WorkerGovernanceTurnExecutor,
} from '../runtime/worker-governance-turn-executor.js';
import { workerStorageDefaultWorkSlotRef } from '../runtime/worker-storage-binding-records.js';
import {
  acceptWorkspaceBaseline,
  acceptWorkspaceCapture,
  authorizeWorkspaceBaselineInitialization,
} from '../runtime/workspace-snapshot-chain.js';
import {
  listWorkspaceInputSnapshots,
  listWorkspaceMaterializationRecords,
} from '../runtime/workspace-sync-records.js';
import { requireSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  mutateAdmittedTestNanoHost,
  openAdmittedTestNanoHost,
  readAdmittedBackendSession,
  readAdmittedNanoHostNamed,
  readTestEvidence,
  testNanoHostRecoveryJoins,
} from '../test-support/admitted-nanohost.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { seedWritableGitRepository } from '../test-support/git-repository.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import {
  connectTestNanoHost,
  enrollTestNanoHost,
  serveTestNanoHostTransport,
  type TestHarnessBindings,
  type TestHarnessCommand,
  testNanoHostConfig,
} from '../test-support/nanohost-peer.js';
import {
  retainPreparedTestNanoHostSubmission,
  seedTestNanoHostWorkerLaunch,
} from '../test-support/nanohost-worker-lease.js';
import {
  admitTestNativeEnvironmentForRoot,
  recordTestNativeRuntimeTarget,
} from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  threadProof,
} from '../test-support/native-factory-admission.js';
import { testImageInspected } from '../test-support/native-turn.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { stockCreateReceipt } from '../test-support/stock-nanohost-peer.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { commandInputHash } from './control-store-input.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { inspectCoreNanoHostRecoveryRelease } from './core-journal-native.js';
import { openWorkspaceDb } from './db.js';
import { readNanoHostCleanupOnly, readNanoHostRecoveryLease } from './nanohost-recovery-native.js';
import { readRetainedNanoHostSubmission } from './nanohost-submitted-lease.js';
import { nanoHostWorkerLineage } from './nanohost-worker-binding.js';

const createdRoots: string[] = [];

afterAll(async () => {
  await shutdownControlStoreWorkerClient();
  for (const root of createdRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function runTestGit(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], { cwd, encoding: 'utf8' });
}

/** Faults at the accepted-baseline or Native liveness crossing immediately before turn.start. */
type NativePreSubmissionFault =
  | 'unproved'
  | 'foreign-thread'
  | 'foreign-slot'
  | 'corrupt-cursor'
  | 'corrupt-receipt'
  | 'ready-before-export'
  | 'startup-deadline'
  | 'startup-ack-lost'
  | 'authority-revoked-materialization'
  | 'authority-revoked-stale-attachment';

/**
 * Drives the actual Core, governance, Native preparation and submission consumers through one
 * connected NanoHost peer (`host.exchange`, `host.harnessPoll`, and `host.settleHarness`).
 * Each fault mutates the exact retained fact its consumer reads.
 */
async function assertNativePreSubmissionFault(fault: NativePreSubmissionFault): Promise<void> {
  let testFinished = false;
  onTestFinished(() => {
    testFinished = true;
  });

  const coreDb = await createNativeFactoryCoreDb(`openkit-pre-submit-${fault}-`);
  createdRoots.push(coreDb.dataRoot);
  const workspaceId = DEMO_WORKSPACE_ID;
  const threadId = DEMO_THREAD_ID;
  const ownerUserId = ensureLocalUser(coreDb);
  await createDemoStore({ dataRoot: coreDb.dataRoot });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
  await shutdownControlStoreWorkerClient();
  const store = new FsStore({ dataRoot: coreDb.dataRoot });

  const workspaceConfigRoot = join(coreDb.dataRoot, 'workspaces', workspaceId, 'config');
  mkdirSync(workspaceConfigRoot, { recursive: true });
  writeFileSync(
    join(workspaceConfigRoot, 'workspace.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      workspace: {
        name: 'Pre-submission fault fixture',
        policy: { mediation: EMPTY_POLICY_DOCUMENT },
      },
    })
  );

  const agentSetup = createTestAgentSetup({
    requiredCapabilities: ['trusted-worker-inference-relay'],
  });
  const commit = 'e'.repeat(40);
  const sourceCatalog: NonNullable<
    ResolveAgentEnvironmentPackageInput['workspaceDataSourceCatalog']
  > = WorkspaceDataSourceCatalogSchema.parse({
    schemaVersion: 1,
    sources: [
      {
        access: 'read-write',
        allowedSlotKinds: ['worktree'],
        displayName: 'Main repository',
        id: 'repo_default',
        kind: 'git',
        locator: { url: 'https://example.invalid/source.git', commit },
        sensitivity: 'internal',
        status: 'active',
      },
    ],
  });

  const requestId = '00000000-0000-4000-8000-000000000270';
  const workerRequest = 'Prepare worker context';
  const turn = await store.createTurn(
    workspaceId,
    threadId,
    workerRequest,
    { kind: 'user', id: ownerUserId },
    null,
    {
      status: 'pending',
      agentId: agentSetup.manifest.id,
      executorKind: 'worker',
      triggerSource: { kind: 'user-input', summary: 'Direct Worker input.' },
    }
  );
  const launchId = testEntityId('launch', `pre_submit_${turn.id}`);
  const attemptId = testEntityId('attempt', `lease_${turn.id}`);
  const sandboxBindingRef = `lease-binding:${turn.id}`;
  const readyDigest = fault === 'ready-before-export' ? 'c'.repeat(64) : null;
  let injected = false;

  const storage = await openAdmittedTestNanoHost(coreDb);
  const nanohostConfig = testNanoHostConfig(coreDb.dataRoot);
  const serverConfigRoot = join(coreDb.dataRoot, 'config');
  mkdirSync(serverConfigRoot, { recursive: true });
  writeFileSync(
    join(serverConfigRoot, 'server.jsonc'),
    JSON.stringify({ schemaVersion: 1, mode: 'local', nanohost: nanohostConfig }, null, 2)
  );
  const fileAdmission = new FileStorageAdmission(coreDb.dataRoot, () => 0n);
  const configManager = createRuntimeConfigManager({
    dataRoot: coreDb.dataRoot,
    initialSnapshot: createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(coreDb.dataRoot),
      dataRoot: coreDb.dataRoot,
      agentManifests: [agentSetup.manifest],
      gatewayConfig: createTestGatewayConfig(),
      workspaceDataSourceCatalogs: [
        {
          workspaceId,
          path: 'data-sources.jsonc',
          catalog: sourceCatalog,
        },
      ],
    }),
  });
  await configManager.bindNativePolicyPublication(coreDb);

  const sessionAuthority = createNanoHostTransportSessionAuthority();
  const nanoHostSessionDispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage: storage,
    sessionAuthority,
    fileAdmission,
  });
  const runtime = createConfiguredWorkerLifecycleRuntime({
    nanoHostRecovery: testNanoHostRecoveryJoins(storage),
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    fileAdmission,
    coreDb,
    store,
    readRuntimeConfig: () => configManager.current(),
    env: {},
    workerControlGateway: new WorkerControlGateway(),
    nanoHostSessionDispatch,
  });
  const app = createApp({
    coreDb,
    dataRoot: coreDb.dataRoot,
    store,
    mode: 'local',
    nanoHostStorage: storage,
    nanohostTransportSessionAuthority: sessionAuthority,
    nanoHostSessionDispatch,
    workerLifecycleRuntime: runtime,
    fileAdmission,
    releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
    runtimeConfigManager: configManager,
  });
  runtime.executionReconciler.stop();
  const transport = await serveTestNanoHostTransport(app);
  const secret = await enrollTestNanoHost(storage.value, nanohostConfig, ownerUserId);
  const host = await connectTestNanoHost({ transport, secret });
  await host.open();

  const inputRef = await stageSchedulerStartInput(
    coreDb.dataRoot,
    { workspaceId, threadId, turnId: turn.id },
    requestId,
    workerRequest
  );
  const queued = await admitCoreScheduler(coreDb, {
    mode: 'create',
    entry: {
      backendId: 'nanohost',
      queueEntryId: `queue_${turn.id}`,
      requestId,
      requestedAgentId: agentSetup.manifest.id,
      timestamp: new Date().toISOString(),
      triggerActor: { kind: 'user', id: ownerUserId },
      workspaceId,
      threadId,
      turnId: turn.id,
      inputRef,
    },
  });
  if (queued.kind !== 'queue') throw new Error('Expected pre-submission queue entry.');
  await createSchedulerExecutionAttemptAsync(coreDb, {
    entry: queued.entry,
    attemptId,
    preparationInput: { turnInput: workerRequest },
    now: () => new Date().toISOString(),
  });
  await bindSchedulerExecutionAttemptSession(coreDb, {
    attemptId,
    launchId,
    now: () => new Date().toISOString(),
  });
  await finalizeSchedulerExecutionAttemptInput(coreDb, {
    attemptId,
    inputRef: `aepsnap_${turn.id}_${launchId}`,
    bindingRef: sandboxBindingRef,
    now: () => new Date().toISOString(),
  });

  const readCleanup = () => {
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    const submission = readRetainedNanoHostSubmission(coreDb, attemptId);
    return readTestEvidence(coreDb, (sqlite) => {
      const preparation = readNanoHostCleanupOnly(sqlite, attempt);
      if (preparation?.proof)
        return {
          requestId: preparation.proof.occurrence?.deleteRequestId,
          receipt: preparation.proof.physicalCleanup,
        };
      if (!submission || !readNanoHostWorkerLease({ sqlite }, submission.lease.grant, attempt))
        return null;
      const { proof } = readNanoHostRecoveryLease(sqlite, submission.lease);
      return {
        requestId: proof.cleanupOccurrence?.deleteRequestId,
        receipt: proof.physicalCleanup,
      };
    });
  };
  const cleanupCommands: Array<{ requestId: string | undefined; claimed: string | undefined }> = [];
  let createdSandboxId: string | undefined;
  let sandboxDeleteCount = 0;

  const backend = (runtime.turnExecutor as unknown as { readonly backend: WorkerGovernanceBackend })
    .backend;
  const prepare = backend.prepareLaunch.bind(backend);

  const readyHandle = () =>
    readTestEvidence(coreDb, (sqlite) =>
      sqlite
        .prepare(
          "SELECT native_handle_digest AS digest FROM harness_handles WHERE launch_id=? AND native_handle_state='ready'"
        )
        .all(launchId)
    );

  const baseline = readyDigest
    ? vi
        .spyOn(
          backend as WorkerGovernanceBackend & {
            ensureWorkspaceBaseline(): Promise<void>;
          },
          'ensureWorkspaceBaseline'
        )
        .mockImplementationOnce(async () => {
          // Keep the fault before any new effect can replace the consumed session.open.
          expect(readyHandle()).toEqual([{ digest: readyDigest }]);
          expect(threadProof(coreDb, { workspaceId, threadId })).toMatchObject({
            turnId: turn.id,
            launchId,
            nativeHandleDigest: readyDigest,
          });
          injected = true;
          throw new Error('reference import failed');
        })
    : undefined;

  const changedAttachment = fault === 'authority-revoked-stale-attachment';
  const revocation = fault === 'authority-revoked-materialization' || changedAttachment;
  const originalRelease = () =>
    coreDb.sqlite
      .prepare(`SELECT step_id FROM control_execution_steps
    WHERE execution_id=? AND state='completed' AND json_extract(control_json,'$.kind')='release'`)
      .all(`scheduler-lifecycle:${attemptId}`);
  const materialize = backend.materialize.bind(backend);
  const materializing = revocation
    ? vi.spyOn(backend, 'materialize').mockImplementation(async (...args) => {
        const result = await materialize(...args);
        await markSchedulerExecutionAttemptClosing(coreDb, {
          attemptId,
          cause: 'authority-revoked',
          now: () => new Date().toISOString(),
        });
        if (changedAttachment) {
          const ref = result.retainedStorage!.storageRef;
          const mutated = await mutateAdmittedTestNanoHost(coreDb, (sqlite) =>
            sqlite
              .prepare(`UPDATE worker_storage_bindings
            SET attachment_generation=attachment_generation+1 WHERE storage_ref=?`)
              .run(ref)
          );
          expect(mutated.changes).toBe(1);
        }
        injected = true;
        return result;
      })
    : undefined;

  const submit = revocation ? vi.spyOn(backend, 'submit') : undefined;
  const preparing = vi.spyOn(backend, 'prepareLaunch').mockImplementation(async (...args) => {
    if (revocation) return;
    const materialization = args[0];
    if (fault === 'corrupt-receipt') {
      // A retained cursor is valid; its exact launch collection receipt is the corrupted input.
      // The Native collection consumer must read this receipt instead of rescanning or submitting.
      const storageInfo = materialization.retainedStorage!;
      const binding = (await readAdmittedNanoHostNamed(coreDb, 'nanohost.storage-binding-by-ref', {
        storageRef: storageInfo.storageRef,
      }))!;
      expect(createdSandboxId).toEqual(expect.any(String));
      const identity = {
        workspaceId,
        storageRef: binding.storageRef,
        scopeDigest: binding.scopeDigest,
        attachmentGeneration: binding.attachmentGeneration,
        sandboxId: createdSandboxId!,
        workSlot: storageInfo.workSlotRef,
        collectionId: 'baseline',
        launchId,
        threadId,
        turnId: turn.id,
        packageSnapshotId: materialization.packageSnapshotId,
      };
      const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        authorizeWorkspaceBaselineInitialization(db, identity);
        acceptWorkspaceBaseline(
          db,
          identity,
          {
            tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
            manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
          },
          null,
          commit
        );
        acceptWorkspaceCapture(
          db,
          {
            ...identity,
            collectionId: `launch-${createHash('sha256').update(materialization.packageSnapshotId).digest('hex')}`,
          },
          { outcome: 'no_new_head', unstable: false },
          null
        );
        db.sqlite
          .prepare(
            "UPDATE workspace_snapshot_collections SET result_json=json_set(result_json, '$.outcome', 'future')"
          )
          .run();
        injected = true;
      } finally {
        db.sqlite.close();
      }
    }
    await prepare(...args);
    if (fault === 'corrupt-receipt' || readyDigest) return;
    const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
    try {
      const cursors = db.sqlite
        .prepare('SELECT baseline_identity_json AS identity FROM workspace_snapshot_cursors')
        .all() as { identity: string }[];
      expect(cursors).toHaveLength(1);
      expect(JSON.parse(cursors[0]!.identity)).toMatchObject({
        launchId,
        threadId,
        turnId: turn.id,
        workspaceId,
        packageSnapshotId: materialization.packageSnapshotId,
      });
      if (fault === 'unproved')
        db.sqlite
          .prepare('UPDATE workspace_snapshot_cursors SET accepted_base_json=NULL, head_json=NULL')
          .run();
      if (fault === 'foreign-thread')
        db.sqlite
          .prepare(
            "UPDATE workspace_snapshot_cursors SET baseline_identity_json=json_set(baseline_identity_json, '$.threadId', ?)"
          )
          .run(testEntityId('th', 'foreign-thread'));
      if (fault === 'foreign-slot')
        db.sqlite.prepare("UPDATE workspace_snapshot_cursors SET work_slot='foreign-slot'").run();
      if (fault === 'corrupt-cursor')
        db.sqlite
          .prepare('UPDATE workspace_snapshot_cursors SET head_json=?')
          .run(JSON.stringify({ tree: 'unknown', manifest: 'b'.repeat(40) }));
      if (fault === 'startup-deadline') {
        const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(Date.parse(nanoHostStartupDeadline(attempt)) + 1));
      }
      injected = true;
    } finally {
      db.sqlite.close();
    }
  });

  const cleanup = vi.spyOn(backend, 'cleanupSession');
  const commands: string[] = [];
  const acceptedPreparationOperations: string[] = [];
  let done = false;
  let failure: unknown;

  const running = withWorkerWorkspaceMembership(
    coreDb,
    { mode: 'workspace', workspaceId, memberUserIds: [ownerUserId] },
    () =>
      runtime.turnExecutor.startTurn(store, turn.id, workerRequest, {
        attemptId,
        launchId,
        requestId,
        sandboxBindingRef,
        triggerActor: turn.triggerActor,
        agentSetup,
        workspaceDataSourceCatalog: sourceCatalog,
        workspaceRoots: [
          {
            access: 'read-write',
            id: 'repo_default',
            sourceKind: 'remote-git',
            sourceCommit: commit,
            workerPath: '/workspace/openkit',
          },
        ],
        workspaceSourceRefs: { repo_default: 'repo_default' },
      })
  )
    .catch((error: unknown) => {
      failure = error;
    })
    .finally(() => {
      done = true;
    });

  // Drive the single connected Host through its real object-exchange and Harness poll/result routes.
  const imageDigest = `sha256:${'a'.repeat(64)}`;
  const answered = new Set<string>();
  const createFacts = new Map<string, Record<string, unknown>>();
  const createStorage = new Map<
    string,
    { storageRef: string; scopeDigest: string; attachmentGeneration: number }
  >();
  let bindings: TestHarnessBindings | undefined;
  let sandboxAbsent = false;
  const pollBody = { schemaVersion: 2, releaseIdentity: TEST_WORKER_RELEASE_IDENTITY };
  const report = (status: HostObjectStatus) => host.exchange([status]);

  const answerObject = async (object: (typeof host.desired)[number]) => {
    if (object.kind === 'image' && object.want === 'run') {
      await report(
        object.spec.operation === 'acquire'
          ? {
              id: object.id,
              kind: 'image',
              phase: 'succeeded',
              attempt: 1,
              result: { digest: imageDigest },
            }
          : testImageInspected(object.id, { digest: imageDigest })
      );
    } else if (object.kind === 'sandbox' && object.want === 'run' && !createFacts.has(object.id)) {
      const spec = object.spec;
      const epoch = host.host.physicalEpoch;
      createdSandboxId = spec.sandboxId;
      const facts: Record<string, unknown> = {
        requestId: spec.createRequestId,
        ...stockCreateReceipt(
          { ...(spec.createInput ?? {}), sandboxId: spec.sandboxId, storage: spec.storage },
          epoch
        ).live,
      };
      createFacts.set(object.id, facts);
      if (spec.storage) {
        createStorage.set(object.id, {
          storageRef: spec.storage.storageRef,
          scopeDigest: spec.storage.scopeDigest,
          attachmentGeneration: spec.storage.attachmentGeneration,
        });
      }
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'attempting',
        attempt: 1,
        step: 'bridge.open',
        startedAtMs: 0,
        deadlineMs: 0,
        facts,
      });
    } else if (object.kind === 'sandbox' && object.want === 'run') {
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'running',
        attempt: 1,
        facts: { ...createFacts.get(object.id), bridgeOpen: true },
      });
      bindings = {
        integrationBindingRef: object.spec.sandboxIntegrationBindingRef,
        sandboxBindingRef: object.spec.sandboxBindingRef,
      };
    } else if (object.kind === 'sandbox' && object.want === 'absent') {
      sandboxDeleteCount += 1;
      if (revocation) {
        expect(originalRelease()).toEqual([]);
        expect(readCleanup()?.receipt).toBeUndefined();
      }
      cleanupCommands.push({
        requestId: object.spec.deleteRequestId,
        claimed: readCleanup()?.requestId,
      });
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'releasing',
        attempt: 1,
        step: 'bridge.close',
        startedAtMs: 0,
        deadlineMs: 0,
      });
      const epoch = host.host.physicalEpoch;
      const attachedStorage = createStorage.get(object.id);
      await report({
        id: object.id,
        kind: 'sandbox',
        phase: 'absent',
        proof: {
          kind: 'exact_stop',
          incarnationId: object.spec.incarnationId,
          sandboxId: object.spec.sandboxId,
          originPhysicalEpoch: epoch,
          observingPhysicalEpoch: epoch,
          writerObservation: attachedStorage
            ? {
                state: 'detached',
                storageRef: attachedStorage.storageRef,
                scopeDigest: attachedStorage.scopeDigest,
                attachmentGeneration: attachedStorage.attachmentGeneration,
              }
            : {},
        },
      });
      sandboxAbsent = true;
    } else if (object.kind === 'transfer' && object.want === 'run') {
      const spec = object.spec;
      const result: Record<string, unknown> =
        spec.operation === 'import'
          ? { state: 'imported' }
          : spec.operation === 'collect'
            ? spec.mode === 'baseline'
              ? {
                  requestId: object.id,
                  outcome: 'baseline',
                  head: {
                    tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                    manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
                  },
                }
              : { requestId: object.id, outcome: 'no_new_head', unstable: false }
            : { requestId: object.id, state: 'absent' };
      await report({ id: object.id, kind: 'transfer', phase: 'succeeded', attempt: 1, result });
    }
  };

  try {
    while (!done && !testFinished) {
      await host.exchange();
      for (const object of host.desired) {
        const key = `${object.id}\u0000${object.want}\u0000${createFacts.has(object.id)}`;
        if (answered.has(key)) continue;
        answered.add(key);
        await answerObject(object);
      }
      if (bindings && !sandboxAbsent) {
        const reply = await host.harnessPoll(bindings, pollBody);
        if (reply.status === 200) {
          const command = JSON.parse(reply.body) as TestHarnessCommand;
          if (command.operation === 'session.open') {
            const preparation = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
            expect(preparation).toMatchObject({ phase: 'open', deadline: null });
            expect(preparation.operationId).toEqual(expect.any(String));
            acceptedPreparationOperations.push(preparation.operationId!);
          }
          commands.push(command.operation);
          if (fault === 'startup-ack-lost' && command.operation === 'turn.start') {
            // The admitted command reached the outside peer. Lose only its result and advance the
            // original clock, so expiry alone cannot prove that this attempt never enqueued.
            const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date(Date.parse(nanoHostStartupDeadline(attempt)) + 1));
            runtime.failNanoHostHarnessDelivery(
              command as Parameters<typeof runtime.failNanoHostHarnessDelivery>[0],
              new Error('Native submission liveness or adoption proof is unavailable.')
            );
            continue;
          }
          const disposition =
            command.operation === 'turn.start' ? ('refused' as const) : ('succeeded' as const);
          const body =
            command.operation === 'turn.start'
              ? {
                  reasonCode: 'dependency_failed',
                  message: 'Unexpected turn.start at the pre-submission fault.',
                }
              : command.operation === 'session.close'
                ? { state: 'closed', privateState: 'absent', childState: 'absent' }
                : command.operation === 'session.open'
                  ? {
                      state: 'open',
                      maxActiveTurns: command.body.maxActiveTurns,
                      nativeHandleState: readyDigest ? 'ready' : 'pending',
                      nativeHandleDigest: readyDigest,
                      workspaceGitBaseline: {
                        commit,
                        tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
                      },
                    }
                  : {
                      state: 'open',
                      childState: 'absent',
                      cleanupState: 'clean',
                      nativeHandleState: 'pending',
                      nativeHandleDigest: null,
                    };
          await host.settleHarness(bindings, command, body, disposition);
        } else if (reply.status !== 204 && !sandboxAbsent && !done) {
          throw new Error(`Harness poll refused ${reply.status}: ${reply.body}`);
        }
      }
      if (!done) await Promise.race([running, delay(5)]);
    }

    expect(
      done,
      'The actual Native refusal and cleanup must finish within the existing test timeout.'
    ).toBe(true);
    await running;
    expect(
      injected,
      `The exact named fault must be installed after real materialization: ${(failure as Error)?.message ?? 'no failure'}.`
    ).toBe(true);

    if (revocation) {
      expect((failure as Error).message).toContain(
        'Execution authority was revoked before the operation.'
      );
      expect(submit).not.toHaveBeenCalled();
      expect(readRetainedNanoHostSubmission(coreDb, attemptId)).toBeNull();
      expect(commands).not.toContain('session.open');
      if (changedAttachment) {
        expect(cleanup).not.toHaveBeenCalled();
        expect(cleanupCommands).toEqual([]);
        expect(readCleanup()).toBeNull();
        expect(originalRelease()).toEqual([]);
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
          phase: 'closing',
          terminalCause: 'authority-revoked',
          fenceRef: null,
        });
        return;
      }
      expect(cleanup).toHaveBeenCalled();
      expect(sandboxDeleteCount).toBe(1);
      expect(await readAdmittedBackendSession(coreDb, attemptId)).toMatchObject({
        state: 'cleaned',
      });
      expect(cleanupCommands).toEqual([
        { requestId: expect.any(String), claimed: cleanupCommands[0]?.requestId },
      ]);
      expect(readCleanup()).toMatchObject({
        requestId: cleanupCommands[0]!.requestId,
        receipt: { observedAt: expect.any(String) },
      });
      expect(originalRelease()).toHaveLength(1);
      return;
    }

    expect(commands).toContain('session.open');
    if (readyDigest) {
      expect((failure as Error).message).toContain('reference import failed');
      expect(preparing).toHaveBeenCalledOnce();
      expect(commands).not.toContain('turn.start');
      expect(readRetainedNanoHostSubmission(coreDb, attemptId)).toBeNull();
      expect(readyHandle()).toEqual([{ digest: readyDigest }]);
      expect(threadProof(coreDb, { workspaceId, threadId })).toMatchObject({
        turnId: turn.id,
        launchId,
        nativeHandleDigest: readyDigest,
      });
      // This T1 has effects. Idle maintenance cannot release it without the original fence.
      for (const _ of ['inspect', 'repeat']) {
        await runtime.executionReconciler.runOnce();
        expect(attempts.requireSchedulerExecutionAttempt(coreDb, attemptId)).toMatchObject({
          phase: 'closing',
          fenceRef: null,
        });
        expect(cleanup).not.toHaveBeenCalled();
        expect(cleanupCommands).toEqual([]);
        expect(readCleanup()).toBeNull();
        expect(readyHandle()).toEqual([{ digest: readyDigest }]);
        expect(threadProof(coreDb, { workspaceId, threadId })).toMatchObject({
          turnId: turn.id,
          launchId,
          nativeHandleDigest: readyDigest,
        });
      }
      return;
    }

    const readReleases = () =>
      coreDb.sqlite
        .prepare(
          "SELECT step_id FROM control_execution_steps WHERE execution_id=? AND step_id='worker-terminal-release' AND state='completed'"
        )
        .all(attemptId);

    if (fault === 'startup-ack-lost') {
      expect(commands.filter((kind) => kind === 'turn.start')).toEqual(['turn.start']);
      expect(readRetainedNanoHostSubmission(coreDb, attemptId)?.lease.attempt).toMatchObject({
        phase: 'closing',
        fenceRef: null,
      });
      expect(cleanup).not.toHaveBeenCalled();
      expect(sandboxDeleteCount).toBe(0);
      expect(readReleases()).toHaveLength(0);
      return;
    }

    expect(commands).not.toContain('turn.start');
    expect(failure).toBeInstanceOf(Error);
    const primary = failure instanceof AggregateError ? failure.errors[0] : failure;
    if (fault === 'corrupt-cursor' || fault === 'corrupt-receipt') {
      expect(primary).toMatchObject({
        code: 'operation_storage_unavailable',
        status: 503,
      });
      expect((primary as Error).message).toBe('NanoHost runtime storage is unavailable.');
    } else {
      expect((primary as Error).message).toMatch(
        fault === 'startup-deadline'
          ? /^Native submission liveness or adoption proof is unavailable\.$/
          : /accepted baseline/
      );
    }
    const attempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
    if (fault === 'startup-deadline') {
      expect(cleanupCommands).toEqual([
        { requestId: expect.any(String), claimed: cleanupCommands[0]?.requestId },
      ]);
      expect(readCleanup()).toMatchObject({
        requestId: cleanupCommands[0]!.requestId,
        receipt: { observedAt: expect.any(String) },
      });
    } else {
      expect(cleanupCommands).toHaveLength(0);
      expect(sandboxDeleteCount).toBe(0);
      expect(readCleanup()).toBeNull();
      expect(readReleases()).toHaveLength(0);
      const submitted = readRetainedNanoHostSubmission(coreDb, attemptId);
      if (fault === 'corrupt-receipt') {
        expect(submitted).toBeNull();
        expect(
          attempts
            .listOpenSchedulerExecutionAttempts(coreDb)
            .some((owner) => owner.attemptId === attemptId)
        ).toBe(true);
        expect((await readAdmittedBackendSession(coreDb, attemptId))?.state).toBe('materialized');
      } else {
        expect(submitted?.lease.grant).toMatchObject({
          attemptId,
          operationId: attempt.operationId,
          deadline: attempt.deadline,
        });
        expect(
          readExecutionJournalRoot(coreDb, submitted!.lease.grant.execution).exclusionRefs
        ).toEqual(
          expect.arrayContaining([
            `workspace:${attempt.workspaceId}`,
            `thread:${attempt.threadId}`,
            `turn:${attempt.turnId}`,
            `session:${attempt.launchId}`,
          ])
        );
      }
    }
    expect(attempt.operationId).toEqual(expect.any(String));
    // Corrupt retained collection is refused during preparation, before a submit intent exists.
    // Its successful fixed effects are accepted; that does not claim native Turn acceptance.
    expect(attempt.disposition).toBe(fault === 'corrupt-receipt' ? 'accepted' : 'unknown');
    expect(attempt.deadline).toEqual(fault === 'corrupt-receipt' ? null : expect.any(String));
    if (fault === 'corrupt-receipt')
      expect(acceptedPreparationOperations).toContain(attempt.operationId);
    const failedBeforeSubmit = fault === 'startup-deadline';
    expect(attempt.phase).toBe(failedBeforeSubmit ? 'closed' : 'closing');
    expect(attempt.fenceRef).toEqual(failedBeforeSubmit ? expect.any(String) : null);
    if (failedBeforeSubmit) expect(attempt.outcomeRef).toBe(`turn:${turn.id}:failed`);
    if (fault === 'startup-deadline') {
      const original = readRetainedNanoHostSubmission(coreDb, attemptId);
      expect(original?.lease.grant).toMatchObject({
        attemptId,
        operationId: attempt.operationId,
        deadline: attempt.deadline,
      });
      expect(Date.now()).toBeGreaterThan(Date.parse(nanoHostStartupDeadline(attempt)));
      expect(readReleases()).toHaveLength(1);
      const fence = coreDb.sqlite
        .prepare(`SELECT step_id AS stepId FROM control_execution_steps
          WHERE execution_id=? AND json_extract(invocation_json, '$.carriage.kernelEvidence.kind')='fence'`)
        .get(attemptId) as { stepId: string };
      const step = readExecutionJournalInvocation(coreDb, {
        execution: original!.lease.grant.execution,
        stepId: fence.stepId,
      });
      const evidence = step.carriage.kernelEvidence;
      if (evidence?.kind !== 'fence') throw new Error('Startup release has no original fence.');
      const workspace = openWorkspaceDb(coreDb.dataRoot, workspaceId);
      try {
        const inspect = () =>
          readTestEvidence(coreDb, (sqlite) => {
            const retained = readNanoHostCleanupOnly(sqlite, attempt);
            const receipt = retained?.proof?.physicalCleanup;
            const target =
              retained && getNanoHostRuntimeTarget({ sqlite }, retained.session.runtimeTargetId);
            if (!receipt || !target)
              throw new Error('Startup release has no original physical receipt.');
            return inspectCoreNanoHostRecoveryRelease(
              coreDb,
              {
                attemptId,
                fenceRef: attempt.fenceRef!,
                recoveryExpectedRevision: Number(step.control.authorityRefs[0]),
                target: {
                  targetId: target.targetId,
                  identityId: target.identityId,
                  deploymentId: target.deploymentId,
                  connectionGeneration: receipt.connectionGeneration,
                  physicalEpoch: receipt.physicalEpoch,
                },
                coveredScopeRefs: evidence.proof.coveredScopeRefs,
              },
              { native: sqlite, workspace }
            );
          });
        const originalReceipt = inspect();
        expect(originalReceipt.state).toBe('settled');
        expect(inspect()).toEqual(originalReceipt);
        expect(readReleases()).toHaveLength(1);
        expect(sandboxDeleteCount).toBe(1);
      } finally {
        workspace.sqlite.close();
      }
    }
  } finally {
    if ((fault === 'startup-deadline' || fault === 'startup-ack-lost') && vi.isFakeTimers())
      vi.useRealTimers();
    materializing?.mockRestore();
    submit?.mockRestore();
    preparing.mockRestore();
    baseline?.mockRestore();
    cleanup.mockRestore();
    await host.disconnect().catch(() => undefined);
    await transport.close().catch(() => undefined);
    await shutdownControlStoreWorkerClient();
    coreDb.sqlite.close();
  }
}

describe('worker source catalog overrides and pre-submission native faults', () => {
  it.each([
    'source',
    'cursor',
    'historical',
    'unproved',
    'foreign-thread',
    'foreign-slot',
    'corrupt-cursor',
    'corrupt-receipt',
    'ready-before-export',
  ] as const)(
    'passes workspace source catalog context and accepted base into the resolved handoff (override: %s)',
    async (mode) => {
      if (!['source', 'cursor', 'historical'].includes(mode)) {
        await assertNativePreSubmissionFault(mode as NativePreSubmissionFault);
        return;
      }
      const overrideBase = mode !== 'source';
      const coreDb = await createNativeFactoryCoreDb(`openkit-source-override-${mode}-`);
      createdRoots.push(coreDb.dataRoot);
      const workspaceId = DEMO_WORKSPACE_ID;
      const threadId = DEMO_THREAD_ID;
      const ownerUserId = ensureLocalUser(coreDb);
      await createDemoStore({ dataRoot: coreDb.dataRoot });
      await shutdownControlStoreWorkerClient();
      recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
      await shutdownControlStoreWorkerClient();
      const store = new FsStore({ dataRoot: coreDb.dataRoot });

      const repositoryPath = mkdtempSync(join(tmpdir(), 'openkit-source-override-repo-'));
      createdRoots.push(repositoryPath);
      seedWritableGitRepository(repositoryPath);
      const originalCommit = runTestGit(repositoryPath, ['rev-parse', 'HEAD']).trim();
      const acceptedCommit = 'e'.repeat(40);
      const agentSetup = createTestAgentSetup();
      await recordTestNativeRuntimeTarget(coreDb, 'runtime-target-test', {
        deploymentId: 'deployment_fake_executor',
        identityId: 'identity_fake_executor',
        allocationAt: '2026-07-15T00:00:00.000Z',
        readyAt: '2026-07-15T00:00:01.000Z',
      });
      const nativeStorage = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
      const launchId = testEntityId('launch', `as_source_ref_${mode}`);
      const requestId = '00000000-0000-4000-8000-000000000212';
      const createdTurn = await store.createTurn(
        workspaceId,
        threadId,
        'Run with source catalog',
        { kind: 'user', id: ownerUserId },
        null,
        {}
      );
      const turn = await store.updateTurn(createdTurn.id, {
        agentId: agentSetup.manifest.id,
      });
      const inputRef = await stageSchedulerStartInput(
        coreDb.dataRoot,
        { workspaceId, threadId, turnId: turn.id },
        requestId,
        'Run with source catalog'
      );
      const queued = await admitCoreScheduler(coreDb, {
        mode: 'create',
        entry: {
          backendId: 'nanohost',
          queueEntryId: `queue_${turn.id}`,
          requestId,
          requestedAgentId: agentSetup.manifest.id,
          timestamp: new Date().toISOString(),
          triggerActor: { kind: 'user', id: ownerUserId },
          workspaceId,
          threadId,
          turnId: turn.id,
          inputRef,
        },
      });
      if (queued.kind !== 'queue') throw new Error('Expected source catalog queue entry.');
      const attempt = await createSchedulerExecutionAttemptAsync(coreDb, {
        entry: queued.entry,
        preparationInput: { turnInput: 'Run with source catalog' },
        now: () => new Date().toISOString(),
      });
      await bindSchedulerExecutionAttemptSession(coreDb, {
        attemptId: attempt.attemptId,
        launchId,
        now: () => new Date().toISOString(),
      });
      await finalizeSchedulerExecutionAttemptInput(coreDb, {
        attemptId: attempt.attemptId,
        inputRef: `aepsnap_${turn.id}_${launchId}`,
        bindingRef: `lease-binding:${turn.id}`,
        now: () => new Date().toISOString(),
      });

      let lastPackage: AgentEnvironmentPackage | undefined;
      let lastSandboxBindingRef: string | undefined;
      const launchEvidence: Array<() => void> = [];
      const backend: WorkerGovernanceBackend = {
        id: 'nanohost',
        describeCapabilities: async () => ({
          capabilities: ['container', 'transcript-sink', 'worker-control'],
          dynamicCapabilities: [],
          kind: 'openshell',
          version: '0.0.63',
        }),
        validatePackage: async () => [],
        planSession: (pkg) => ({
          launchId: pkg.scope.launchId,
          backendKind: 'openshell',
          backendSessionId: testEntityId('sbxi', pkg.scope.launchId),
          deploymentId: 'deployment_fake_executor',
          packageSnapshotId: pkg.snapshotId,
          runtimeTargetId: 'runtime-target-test',
          stagingDirectoryRef: `server/runtime/worker-backend-sessions/${pkg.snapshotId}`,
          transientProviderInstanceId: null,
        }),
        materialize: async (pkg, context) => {
          lastPackage = pkg;
          lastSandboxBindingRef = context?.sandboxBindingRef;
          await context?.beforeMaterialization?.();
          if (overrideBase) {
            const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
            try {
              const identity = {
                workspaceId: pkg.scope.workspaceId,
                storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
                scopeDigest: `sha256:${'a'.repeat(64)}`,
                attachmentGeneration: 1,
                sandboxId: backend.planSession(pkg).backendSessionId,
                workSlot: (pkg.extensions.openkit as { workerStorage: { workSlotRef: string } })
                  .workerStorage.workSlotRef,
                collectionId: 'baseline',
                launchId: pkg.scope.launchId,
                threadId: pkg.scope.threadId,
                turnId: pkg.scope.turnId,
                packageSnapshotId: pkg.snapshotId,
              };
              authorizeWorkspaceBaselineInitialization(db, identity);
              acceptWorkspaceBaseline(
                db,
                identity,
                { tree: 'a'.repeat(40), manifest: 'b'.repeat(40) },
                'a'.repeat(40),
                acceptedCommit
              );
              if (mode === 'historical') {
                acceptWorkspaceCapture(
                  db,
                  { ...identity, collectionId: 'capture_context' },
                  { outcome: 'no_new_head', unstable: false },
                  null
                );
                db.sqlite
                  .prepare('UPDATE workspace_snapshot_cursors SET accepted_commit = ?')
                  .run('f'.repeat(40));
              }
            } finally {
              db.sqlite.close();
            }
          }
          const openkitExt = pkg.extensions.openkit as
            | {
                sessionWorkspace?: {
                  layout: { slots: Array<{ id: string; path: string }> };
                  materialization: { inputs: Array<{ inputId: string; slotId: string }> };
                };
              }
            | undefined;
          return {
            retainedStorage: {
              attachmentGeneration: 1,
              storageRef: 'wst_00000000-0000-7ac8-9f6c-13552db6aa87',
              workSlotRef: workerStorageDefaultWorkSlotRef(
                pkg.scope.workspaceId,
                pkg.scope.threadId
              ),
            },
            backendKind: 'openshell' as const,
            command: {
              argv: pkg.runtime.command.argv,
              workingDirectory: pkg.runtime.command.workingDirectory,
            },
            controlMode: pkg.control.mode,
            packageId: pkg.packageId,
            packageSnapshotId: pkg.snapshotId,
            requiredCapabilities: pkg.backend.requiredCapabilities,
            sandbox: {
              name: backend.planSession(pkg).backendSessionId,
              source: 'openkit/worker-codex:dev',
              state: 'created' as const,
            },
            workspaceInputs: pkg.workspace.inputs.map((input) => {
              const slotId = openkitExt?.sessionWorkspace?.materialization.inputs.find(
                (entry) => entry.inputId === input.id
              )?.slotId;
              const slotPath = openkitExt?.sessionWorkspace?.layout.slots.find(
                (slot) => slot.id === slotId
              )?.path;
              return {
                access: input.access,
                id: input.id,
                kind: input.kind,
                target: slotPath ?? '/workspace/openkit',
              };
            }),
            ...(overrideBase ? { workspaceBaseCommits: { repo_default: acceptedCommit } } : {}),
          };
        },
        prepareLaunch: async () => {},
        submit: async (input) => {
          const aep = lastPackage!;
          const row = attempts.requireSchedulerExecutionAttempt(coreDb, attempt.attemptId);
          const db = openWorkspaceDb(coreDb.dataRoot, workspaceId);
          const snapshot = requireAgentEnvironmentPackageSnapshot(
            db,
            aep.scope.workspaceId,
            aep.snapshotId
          ).snapshot;
          const records = listWorkspaceMaterializationRecords(db, aep.scope.workspaceId);
          db.sqlite.close();
          const boundSession = store.getTurnLineage(turn)?.launchId;
          const authority = operationAuthorizer.currentWorkerLineageWorkspaceAuthority(
            coreDb,
            {
              workspaceId: aep.scope.workspaceId,
              threadId: aep.scope.threadId,
              turnId: aep.scope.turnId,
              launchId: aep.scope.launchId,
              packageSnapshotId: aep.snapshotId,
              triggerActor: aep.scope.triggerActor,
            },
            'runtime.launch',
            true
          );
          launchEvidence.push(() => {
            expect(row).toMatchObject({
              phase: 'open',
              disposition: 'unknown',
              launchId: aep.scope.launchId,
              inputRef: aep.snapshotId,
            });
            expect(row.operationId).toEqual(expect.any(String));
            expect(snapshot).toEqual(aep);
            expect(records).toContainEqual(
              expect.objectContaining({
                packageSnapshotId: aep.snapshotId,
                inputSnapshotId: `wis_${aep.snapshotId}_repo_default`,
                workspaceId: aep.scope.workspaceId,
                workerSessionId: backend.planSession(aep).backendSessionId,
                base: expect.objectContaining({
                  commit: overrideBase ? acceptedCommit : originalCommit,
                }),
              })
            );
            expect(boundSession).toBe(aep.scope.launchId);
            expect(authority).toBeTruthy();
          });
          return {
            ...input,
            disposition: 'accepted' as const,
            execution: 'pending' as const,
            fenceRef: null,
            outcomeRef: null,
          };
        },
        inspect: async (input) => ({
          ...input,
          disposition: 'accepted' as const,
          execution: 'terminal' as const,
          fenceRef: null,
          outcomeRef: null,
        }),
        cancel: async (input) => ({
          ...input,
          disposition: 'accepted' as const,
          execution: 'unknown' as const,
          fenceRef: null,
          outcomeRef: null,
        }),
        collectEvidence: async () => [],
        collectTranscript: async () => ({
          credentialCheckValues: {
            sensitiveValues: [...(lastSandboxBindingRef ? [lastSandboxBindingRef] : [])],
            loopbackDigests: [
              createHash('sha256').update('a'.repeat(43)).digest('hex'),
              createHash('sha256').update('b'.repeat(43)).digest('hex'),
            ],
            routeTokenHashes: {
              workerControl: createHash('sha256').update(Buffer.alloc(32, 17)).digest('hex'),
              inference: createHash('sha256').update(Buffer.alloc(32, 34)).digest('hex'),
              capability: createHash('sha256').update(Buffer.alloc(32, 51)).digest('hex'),
            },
          },
          itemsJsonl: `${JSON.stringify({
            schemaVersion: 1,
            kind: 'item',
            lineage: {
              workspaceId: lastPackage!.scope.workspaceId,
              threadId: lastPackage!.scope.threadId,
              turnId: lastPackage!.scope.turnId,
              launchId: lastPackage!.scope.launchId,
              packageSnapshotId: lastPackage!.snapshotId,
              requestId: lastPackage!.scope.requestId,
            },
            sequence: 1,
            item: {
              type: 'assistant-message',
              status: 'completed',
              text: 'Governed worker completed the task.',
            },
          })}\n`,
        }),
        collectWorkspaceChanges: async () => [],
        release: async (input) => {
          const { proof: _proof, ...correlation } = input;
          return {
            ...correlation,
            state: 'released' as const,
            fenceRef: `fixture-fence:${input.attemptId}`,
          };
        },
        cleanupSession: async () => {},
      };

      const { owner } = nativeStorage.value;
      const sourceCatalogConfig = WorkspaceDataSourceCatalogSchema.parse({
        schemaVersion: 1,
        sources: [
          {
            access: 'read-write',
            allowedSlotKinds: ['worktree'],
            displayName: 'Main repository',
            id: 'repo_default',
            kind: 'git',
            locator: { url: 'https://example.invalid/source.git', commit: originalCommit },
            sensitivity: 'internal',
            status: 'active',
          },
        ],
      });
      const sourceConfigManager = createRuntimeConfigManager({
        dataRoot: coreDb.dataRoot,
        initialSnapshot: createInMemoryRuntimeConfigSnapshot({
          ...loadRuntimeConfig(coreDb.dataRoot),
          dataRoot: coreDb.dataRoot,
          workspaceDataSourceCatalogs: [
            {
              workspaceId,
              path: 'data-sources.jsonc',
              catalog: sourceCatalogConfig,
            },
          ],
        }),
      });
      await sourceConfigManager.bindNativePolicyPublication(coreDb);
      const finals = new Map<string, string>();
      const executor = new WorkerGovernanceTurnExecutor({
        now: () => new Date().toISOString(),
        fileAdmission: new FileStorageAdmission(coreDb.dataRoot, () => 0n),
        readRuntimeConfig: () => sourceConfigManager.current(),
        backend: {
          ...backend,
          collectTranscript: async (snapshotId) => {
            const transcript = await backend.collectTranscript(snapshotId);
            const final = finals.get(snapshotId);
            if (!final) return transcript;
            return {
              ...transcript,
              eventsJsonl: [transcript.eventsJsonl?.trimEnd(), final, '']
                .filter((line) => line !== undefined)
                .join('\n'),
            };
          },
        },
        coreDb,
        createLaunchId: () => launchId,
        environmentBackend: { kind: 'openshell' },
        readNanoHostEnvironment: owner.readSnapshot,
        commitNanoHostCloseout: owner.classifyRecovery,
        async awaitWorkerCompletion(pkg, attemptId) {
          const original = readRetainedNanoHostSubmission(coreDb, attemptId);
          if (!original) throw new Error('Modeled completion has no original Core grant.');
          const lineage = nanoHostWorkerLineage(original);
          const acceptedAt = new Date().toISOString();
          const terminalData = { status: 'completed', stopReason: 'completed' } as const;
          await owner.workerControlFinalStatus({
            lineage,
            sandboxBindingRef: original.lease.grant.bindingRef!,
            tokenHash: 'a'.repeat(64),
            payload: {
              terminalData,
              acceptedAt,
              eventAcceptedAt: acceptedAt,
              sequence: 1,
            },
          });
          const accepted = await readAdmittedNanoHostNamed(coreDb, 'nanohost.worker-final', [
            lineage,
          ]);
          if (!accepted) throw new Error('Modeled completion has no acknowledged Native final.');
          finals.set(
            pkg.snapshotId,
            JSON.stringify(
              buildWorkerCanonicalTerminalEventRecord({
                lineage,
                sequence: 1,
                data: terminalData,
              })
            )
          );
          return accepted;
        },
        async admitNanoHostSubmission({ attemptId, observedAt = new Date().toISOString() }) {
          const currentAttempt = attempts.requireSchedulerExecutionAttempt(coreDb, attemptId);
          if (readRetainedNanoHostSubmission(coreDb, attemptId))
            return { state: 'inspect-original', attempt: currentAttempt };
          const anchor = await readAdmittedBackendSession(coreDb, attemptId);
          if (!anchor || anchor.workspaceHandoffState !== 'complete')
            throw new Error('The modeled Worker has no exact admitted materialization.');
          const target = await owner.readRuntimeTarget(anchor.runtimeTargetId);
          if (target.state !== 'ready' || !target.value)
            throw new Error('The modeled Worker has no admitted RuntimeTarget.');
          const entry = requireSchedulerAdmissionEntry(coreDb, currentAttempt.queueEntryId);
          const placement = {
            runtimeTargetId: target.value.targetId,
            identityId: target.value.identityId,
            deploymentId: anchor.deploymentId,
            physicalEpoch: anchor.originPhysicalEpoch,
            connectionGeneration: target.value.connectionGeneration,
            workspaceId: anchor.workspaceId,
            threadId: anchor.threadId,
            launchId: anchor.launchId,
          };
          retainPreparedTestNanoHostSubmission(coreDb, {
            admission: entry,
            attemptId,
            targetId: target.value.targetId,
            generation: String(target.value.connectionGeneration),
            observedAt,
            authorityRefs: [entry.queueEntryId, commandInputHash(placement)],
          });
          await seedTestNanoHostWorkerLaunch(
            coreDb,
            attemptId,
            {
              launchId: anchor.launchId,
              packageSnapshotId: anchor.packageSnapshotId,
              workerControlTokenHash: 'a'.repeat(64),
              workerInferenceTokenHash: 'b'.repeat(64),
              workerCapabilityTokenHash: 'c'.repeat(64),
            },
            observedAt
          );
          return {
            state: 'admitted-now',
            attempt: attempts.requireSchedulerExecutionAttempt(coreDb, attemptId),
          };
        },
      });

      try {
        await expect(
          withWorkerWorkspaceMembership(
            coreDb,
            { mode: 'workspace', workspaceId, memberUserIds: [ownerUserId] },
            () =>
              executor.startTurn(store, turn.id, 'Run with source catalog', {
                attemptId: attempt.attemptId,
                launchId,
                agentSetup,
                requestId,
                sandboxBindingRef: `lease-binding:${turn.id}`,
                triggerActor: turn.triggerActor,
                workspaceDataSourceCatalog: sourceCatalogConfig,
                workspaceRoots: [
                  {
                    access: 'read-write',
                    id: 'repo_default',
                    sourceKind: 'remote-git',
                    sourceCommit: originalCommit,
                    workerPath: '/workspace/openkit',
                  },
                ],
                workspaceSourceRefs: { repo_default: 'repo_default' },
              })
          )
        ).resolves.toBeUndefined();

        expect(launchEvidence).toHaveLength(1);
        launchEvidence[0]!();
        expect(lastPackage?.workspace.inputs[0]?.source).toMatchObject({
          catalogEntryDigest: expect.stringMatching(/^sha256:/),
          kind: 'git',
          url: 'https://example.invalid/source.git',
          commit: originalCommit,
          sourceId: 'repo_default',
          sourceRef: 'repo_default',
        });
        const workspaceDb = openWorkspaceDb(coreDb.dataRoot, workspaceId);
        try {
          expect(listWorkspaceInputSnapshots(workspaceDb, workspaceId)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                base: expect.objectContaining({
                  commit: overrideBase ? acceptedCommit : originalCommit,
                }),
                resourceId: 'repo_default',
                sourceId: 'repo_default',
              }),
            ])
          );
          expect(listWorkspaceMaterializationRecords(workspaceDb, workspaceId)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                base: expect.objectContaining({
                  commit: overrideBase ? acceptedCommit : originalCommit,
                }),
                sourceId: 'repo_default',
              }),
            ])
          );
        } finally {
          workspaceDb.sqlite.close();
        }
      } finally {
        await shutdownControlStoreWorkerClient();
        coreDb.sqlite.close();
      }
    },
    60_000
  );

  it.each(['matching', 'changed'] as const)(
    'does not launch when the scheduler lease stops being live during materialization (attachment: %s)',
    async (attachment) => {
      await assertNativePreSubmissionFault(
        attachment === 'matching'
          ? 'authority-revoked-materialization'
          : 'authority-revoked-stale-attachment'
      );
    },
    60_000
  );

  it('does not launch when the startup deadline elapses during materialization', async () => {
    await assertNativePreSubmissionFault('startup-deadline');
  }, 60_000);

  it('holds the original startup after turn.start may have been delivered and its acknowledgement is lost', async () => {
    await assertNativePreSubmissionFault('startup-ack-lost');
  }, 60_000);
});
