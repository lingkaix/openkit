import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { FsStore } from '../lib/store.js';
import { EMPTY_POLICY_DOCUMENT } from '../policy/statements.js';
import { closeSchedulerExecutionAttemptWithoutEffects } from '../runtime/execution-attempts.js';
import {
  claimNanoHostIdleCaptureDrain,
  claimNanoHostIdleSandboxDrain,
  createNanoHostHarnessRuntime,
  drainNanoHostHarnessAdmission,
  openNanoHostHarnessHandle,
  restoreNanoHostSandboxAdmissionIfSafe,
} from '../runtime/nanohost-harness.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import {
  createAndReserveWorkerStorageAttachment,
  workerStorageDefaultWorkSlotRef,
} from '../runtime/worker-storage-bindings.js';
import { recordWorkspaceCaptureRecovery } from '../runtime/workspace-reconciliation-records.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import {
  currentAdmittedTestNanoHostOwner,
  mutateAdmittedTestNanoHost,
  readTestEvidence,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { recordTestNativeRuntimeTarget } from '../test-support/native-environment.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  fixtureSandboxIdentity as nanoHostSandboxId,
} from '../test-support/sandbox-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openCoreDb, openWorkspaceDb, type WorkspaceDb } from './db.js';
import { workspaceDbPath } from './fs-layout.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { nativeProductScope } from './workspace-file-records.js';

const roots: string[] = [];
const handles: (CoreDb | WorkspaceDb)[] = [];
const timestamp = '2098-08-21T00:00:00.000Z';
const physicalEpoch = 'hepoch_019af584-eeee-7abc-8123-456789abcdef';
const sandboxRuntimeId = testEntityId('sbxi', 'restore-sandbox');
const sandboxBindingRef = 'restore-sandbox-binding';
const compatibility = 'a'.repeat(64);

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const db of handles.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Creates real Core anchors and Workspace dispositions before the native restoration owner opens. */
async function fixture(capture = false, drain = true, idle = false) {
  const root = mkdtempSync(join(tmpdir(), 'sandbox-restore-native-'));
  roots.push(root);
  const db = openCoreDb(root);
  handles.push(db);
  applyMigrations(db);
  const ownerUserId = ensureLocalUser(db);
  const store = capture ? new FsStore({ dataRoot: root }) : undefined;
  const workspaceId = store
    ? (await store.createWorkspace('Restore capture')).id
    : testEntityId('ws', 'restore-workspace');
  const threadId = testEntityId('th', 'restore-thread');
  const turnId = testEntityId('tu', 'restore-turn');
  const launchId = testEntityId('launch', 'restore-session');
  const attemptId = testEntityId('attempt', 'restore-attempt');
  if (store) {
    await store.createThread(workspaceId, 'Capture owner', threadId);
    await store.createTurn(
      workspaceId,
      threadId,
      'Exercise admission restoration without a physical effect.',
      { kind: 'user', id: ownerUserId },
      null,
      { turnId }
    );
    await shutdownControlStoreWorkerClient();
  }
  recordWorkspaceOwnerMembership({ coreDb: db, workspaceId, ownerUserId });
  if (capture) {
    const configRoot = join(root, 'workspaces', workspaceId, 'config');
    mkdirSync(configRoot, { recursive: true });
    writeFileSync(
      join(configRoot, 'workspace.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        workspace: { name: 'Restore capture', policy: { mediation: EMPTY_POLICY_DOCUMENT } },
      })
    );
    await createRuntimeConfigManager({ dataRoot: root }).bindNativePolicyPublication(db);
  }
  const target = await recordTestNativeRuntimeTarget(db, 'restore-target', {
    identityId: 'restore-target',
    allocationAt: timestamp,
    readyAt: timestamp,
    physicalEpoch,
  });
  const owner = currentAdmittedTestNanoHostOwner(db)!;
  const authorityTarget = {
    targetId: target.targetId,
    identityId: target.identityId,
    deploymentId: target.deploymentId,
    connectionGeneration: target.connectionGeneration,
    physicalEpoch: target.physicalEpoch,
  };
  const drainJoin = { write: owner.writeIdleHarnessDrain, authority: { target: authorityTarget } };
  const restoreJoin = {
    write: owner.writeIdleHarnessDrain,
    authority: { target: authorityTarget, rollback: { sandboxBindingRef, claimedAt: timestamp } },
  };
  const entry = createSchedulerAdmissionEntry(db, {
    backendId: 'nanohost',
    queueEntryId: 'restore-queue',
    requestId: 'restore-request',
    requestedAgentId: 'restore-agent',
    workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(
      workspaceId,
      turnId,
      'Exercise admission restoration without a physical effect.'
    ),
    triggerActor: { id: ownerUserId, kind: 'user' },
    now: () => timestamp,
  });
  const packageSnapshotId = 'restore-package';
  recordTestExecutionAttempt(db, {
    entry,
    attemptId,
    launchId,
    inputRef: packageSnapshotId,
    bindingRef: sandboxBindingRef,
    sessionCompatibilityKey: 'b'.repeat(64),
    now: () => timestamp,
  });
  const sandboxId = nanoHostSandboxId(sandboxRuntimeId);
  const backendSessionId = nanoHostBackendSessionId(sandboxRuntimeId, packageSnapshotId);
  const anchor = await recordWorkerBackendSessionMaterializing(db, {
    identity: {
      launchId,
      backendKind: 'nanohost',
      backendSessionId,
      deploymentId: target.deploymentId,
      packageSnapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: 'worker-staging/restore',
      transientProviderInstanceId: null,
    },
    backendVersion: null,
    backendLineage: {
      kind: 'reference',
      imageRef: `ghcr.io/openkit/worker@sha256:${'f'.repeat(64)}`,
    },
    lineage: { workspaceId, threadId, turnId },
    sandboxBindingRef,
    now: () => timestamp,
  });
  const workspace = openWorkspaceDb(root, workspaceId);
  handles.push(workspace);
  applyScopedMigrations(workspace);
  if (capture) {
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
    const layout = {
      family: null,
      version: null,
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'arm64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    };
    const authorizeContributors: NonNullable<
      Parameters<typeof createAndReserveWorkerStorageAttachment>[1]
    >['authorizeContributors'] = async (contributors) => {
      const result = await owner.readSnapshot('nanohost.core-workspace-storage-audience', [
        workspaceId,
        {
          workspaceId,
          threadId,
          turnId,
          launchId,
          packageSnapshotId,
          agentId: 'restore-agent',
          triggerActor: { kind: 'user', id: ownerUserId },
        },
        EMPTY_POLICY_DOCUMENT,
        contributors.map(({ workspaceId, threadId, contributorRef }) => ({
          workspaceId,
          threadId,
          contributorRef,
        })),
      ]);
      if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
      expect(result.value.proof).toMatchObject({ attemptId });
      return result.value;
    };
    const reserved = await createAndReserveWorkerStorageAttachment(
      db,
      {
        deploymentId: target.deploymentId,
        runtimeTargetId: target.targetId,
        launchId,
        workspaceId,
        threadId,
        responsibleUserId: ownerUserId,
        purpose: 'work',
        sandboxBindingRef,
        sandboxAllocation: {
          sandboxRuntimeId,
          originPhysicalEpoch: physicalEpoch,
          sandboxBindingRef,
          sandboxIntegrationBindingRef: 'restore-integration',
          sandboxCompatibilityKey: compatibility,
          imageDigest: `sha256:${'f'.repeat(64)}`,
          createRequestId: createHash('sha256')
            .update(JSON.stringify([physicalEpoch, sandboxRuntimeId, sandboxBindingRef]))
            .digest('hex'),
          allocDeadlineAt: new Date(Date.parse(timestamp) + 300_000).toISOString(),
          maxActiveTurns: 1,
        },
        layout,
        now: timestamp,
        authorizeContributors,
      },
      {
        attemptId,
        target,
        readSnapshot: owner.readSnapshot,
        write: owner.writeStorageAttachment,
        expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
      }
    );
    recordWorkspaceCaptureRecovery(
      workspace,
      anchor,
      {
        workspaceId,
        threadId,
        turnId,
        launchId,
        packageSnapshotId,
        sandboxId,
        collectionId: `release-${createHash('sha256').update(packageSnapshotId).digest('hex')}`,
        storageRef: reserved.storageRef,
        scopeDigest: reserved.scopeDigest,
        workSlot: reserved.currentWorkSlotRef!,
        attachmentGeneration: reserved.attachmentGeneration,
      },
      null
    );
  }
  if (capture) workspace.sqlite.pragma('wal_checkpoint(TRUNCATE)');
  workspace.sqlite.close();
  // Harness creation requires the admitted Ready Sandbox record: stage the allocation and
  // its Ready settlement through the production owners before opening the Harness.
  sandboxFixture(db)('ready', {
    allocation: capture
      ? undefined
      : {
          allocDeadlineAt: new Date(Date.parse(timestamp) + 300_000).toISOString(),
          createRequestId: createHash('sha256')
            .update(JSON.stringify([physicalEpoch, sandboxRuntimeId, sandboxBindingRef]))
            .digest('hex'),
          imageDigest: `sha256:${'f'.repeat(64)}`,
          maxActiveTurns: 1,
          originPhysicalEpoch: physicalEpoch,
          runtimeTargetId: target.targetId,
          sandboxBindingRef,
          sandboxCompatibilityKey: compatibility,
          sandboxIntegrationBindingRef: 'restore-integration',
          sandboxRuntimeId,
          timestamp,
        },
    settle: {
      originPhysicalEpoch: physicalEpoch,
      outcome: 'ready',
      sandboxBindingRef,
      ...(capture ? { attemptId } : {}),
      timestamp,
    },
  });
  await createNanoHostHarnessRuntime(owner, {
    adapterId: 'codex',
    adapterVersion: '0.153.4',
    maxActiveTurns: 1,
    harnessBindingRef: 'restore-harness-binding',
    harnessCompatibilityKey: 'd'.repeat(64),
    harnessInstanceId: 'restore-harness',
    imageDigest: `sha256:${'f'.repeat(64)}`,
    originPhysicalEpoch: physicalEpoch,
    runtimeTargetId: target.targetId,
    sandboxBindingRef,
    sandboxCompatibilityKey: compatibility,
    sandboxIntegrationBindingRef: 'restore-integration',
    sandboxRuntimeId,
    timestamp,
  });
  // No Harness operation or physical effect was submitted by this fixture. Close the real
  // prepared attempt before asking the idle claim owner to establish a reversible drain.
  const closed = await closeSchedulerExecutionAttemptWithoutEffects(db, {
    attemptId,
    cause: 'restore-fixture-pre-submission-refusal',
    noOutstandingEffects: true,
    now: () => timestamp,
  });
  expect(closed).toMatchObject({ phase: 'closed', operationId: null, disposition: 'not_accepted' });
  const successorTurnId = testEntityId('tu', 'restore-successor-turn');
  const successorLaunchId = testEntityId('launch', 'restore-successor-session');
  const successorAttemptId = testEntityId('attempt', 'restore-successor-attempt');
  const successorEntry = createSchedulerAdmissionEntry(db, {
    backendId: 'nanohost',
    queueEntryId: 'restore-successor-queue',
    requestId: 'restore-successor-request',
    requestedAgentId: 'restore-agent',
    workspaceId,
    threadId,
    turnId: successorTurnId,
    inputRef: schedulerFixtureInput(
      workspaceId,
      successorTurnId,
      'Exercise successor drain claim with durable B09 selection.'
    ),
    triggerActor: { id: ownerUserId, kind: 'user' },
    now: () => timestamp,
  });
  recordTestExecutionAttempt(db, {
    entry: successorEntry,
    attemptId: successorAttemptId,
    launchId: successorLaunchId,
    inputRef: packageSnapshotId,
    bindingRef: `attempt-binding:${successorAttemptId}`,
    retirementSelection: {
      version: 1,
      queueEntryId: successorEntry.queueEntryId,
      admissionHash: successorEntry.inputHash,
      workspaceId,
      threadId,
      turnId: successorTurnId,
      launchId: successorLaunchId,
      packageSnapshotId,
      agentId: 'restore-agent',
      workSlotRef: workerStorageDefaultWorkSlotRef(workspaceId, threadId),
      storageChoice: null,
      credentialDeclarations: [],
      capabilityIds: [],
      harnessLoginReferenceId: null,
    },
    now: () => timestamp,
  });
  const claim = {
    sandboxRuntimeId,
    sandboxBindingRef,
    sandboxCompatibilityKey: compatibility,
    runtimeTargetId: target.targetId,
    originPhysicalEpoch: physicalEpoch,
    physicalAbsent: false,
    timestamp,
    incoming: {
      attemptId: successorAttemptId,
      workspaceId,
      threadId,
      turnId: successorTurnId,
      packageSnapshotId,
      backendId: 'nanohost',
    },
    // An empty healthy Harness needs no AgentSession proof handoff. The original backend
    // anchor still identifies the Workspace whose capture disposition restoration must read.
    bindings: [],
  };
  if (idle)
    await openNanoHostHarnessHandle(owner, {
      bindingCompatibilityKey: 'b'.repeat(64),
      launchId,
      harnessHandleId: 'restore-session-binding',
      effectiveSetupGeneration: 1,
      harnessInstanceId: 'restore-harness',
      threadId,
      workspaceId,
      timestamp,
    });
  const idleClaim = {
    harnessInstanceId: 'restore-harness',
    harnessBindingRef: 'restore-harness-binding',
    launchId,
    harnessHandleId: 'restore-session-binding',
    attemptId,
    sandboxBindingRef,
    originPhysicalEpoch: physicalEpoch,
  };
  if (drain) await claimNanoHostIdleSandboxDrain(db, claim, drainJoin);
  expect(
    readTestEvidence(db, (sqlite) =>
      sqlite.prepare('SELECT lifecycle_state, drain_state FROM harness_instance_records').all()
    )
  ).toEqual([{ lifecycle_state: 'open', drain_state: drain ? 'draining' : 'accepting' }]);
  expect(
    readTestEvidence(db, (sqlite) =>
      sqlite
        .prepare(
          'SELECT lifecycle_state, health_state, cleanup_state, drain_state FROM sandbox_runtime_records'
        )
        .all()
    )
  ).toEqual([
    {
      lifecycle_state: 'open',
      health_state: 'ready',
      cleanup_state: 'clean',
      drain_state: drain ? 'draining' : 'accepting',
    },
  ]);
  db.sqlite.pragma('query_only = ON');
  return { db, root, workspaceId, claim, idleClaim, owner, drainJoin, restoreJoin };
}

/** Reads all persisted columns, so an unintended state change cannot hide behind the admission projection. */
function tuple(db: CoreDb) {
  return readTestEvidence(db, (sqlite) => ({
    sandbox: sqlite
      .prepare('SELECT * FROM sandbox_runtime_records ORDER BY sandbox_runtime_id')
      .all(),
    harness: sqlite
      .prepare('SELECT * FROM harness_instance_records ORDER BY harness_instance_id')
      .all(),
  }));
}

/** Stops the actual writers and rejoins the same physical NanoHost database. */
async function coldTuple(f: Awaited<ReturnType<typeof fixture>>) {
  await shutdownControlStoreWorkerClient();
  f.db.sqlite.close();
  const reopened = openCoreDb(f.root);
  handles.push(reopened);
  await reopenAdmittedTestNanoHost(reopened);
  return tuple(reopened);
}

it('publishes only both admission fields through native Core and preserves them across reopen', async () => {
  const f = await fixture();
  // A corrupt unrelated Workspace must not participate in this Sandbox's deciding read set.
  const sibling = testEntityId('ws', 'restore-unanchored-sibling');
  const siblingDb = openWorkspaceDb(f.root, sibling);
  applyScopedMigrations(siblingDb);
  siblingDb.sqlite.close();
  const siblingPath = workspaceDbPath(f.root, sibling);
  const damaged = Buffer.from('unreadable unanchored Workspace');
  writeFileSync(siblingPath, damaged);
  const before = tuple(f.db);
  const expected = {
    sandbox: before.sandbox.map((row) => ({ ...(row as object), drain_state: 'accepting' })),
    harness: before.harness.map((row) => ({ ...(row as object), drain_state: 'accepting' })),
  };
  await expect(
    restoreNanoHostSandboxAdmissionIfSafe(f.db, { sandboxRuntimeId }, f.restoreJoin)
  ).resolves.toBeUndefined();
  expect(tuple(f.db)).toEqual(expected);
  expect(await coldTuple(f)).toEqual(expected);
  expect(readFileSync(siblingPath)).toEqual(damaged);
});

it('keeps both drains when the anchored Workspace has an unrecovered capture', async () => {
  const f = await fixture(true);
  const before = tuple(f.db);
  const path = workspaceDbPath(f.root, f.workspaceId);
  const workspaceBytes = readFileSync(path);
  await expect(
    restoreNanoHostSandboxAdmissionIfSafe(f.db, { sandboxRuntimeId }, f.restoreJoin)
  ).resolves.toBeUndefined();
  expect(tuple(f.db)).toEqual(before);
  expect(await coldTuple(f)).toEqual(before);
  expect(readFileSync(path)).toEqual(workspaceBytes);
});

it('refuses a missing anchored Workspace without creating a replacement', async () => {
  const f = await fixture();
  const before = tuple(f.db);
  const path = workspaceDbPath(f.root, f.workspaceId);
  rmSync(path);
  await expect(
    restoreNanoHostSandboxAdmissionIfSafe(f.db, { sandboxRuntimeId }, f.restoreJoin)
  ).resolves.toBeUndefined();
  expect(tuple(f.db)).toEqual(before);
  expect(await coldTuple(f)).toEqual(before);
  expect(existsSync(path)).toBe(false);
});

it('refuses an unreadable anchored Workspace without changing either drain', async () => {
  const f = await fixture();
  const before = tuple(f.db);
  const path = workspaceDbPath(f.root, f.workspaceId);
  const damaged = Buffer.from('unreadable anchored Workspace');
  writeFileSync(path, damaged);
  await expect(
    restoreNanoHostSandboxAdmissionIfSafe(f.db, { sandboxRuntimeId }, f.restoreJoin)
  ).resolves.toBeUndefined();
  expect(tuple(f.db)).toEqual(before);
  expect(await coldTuple(f)).toEqual(before);
  expect(readFileSync(path)).toEqual(damaged);
});

it('rolls back the Sandbox update when the Harness update fails in the actual worker', async () => {
  const f = await fixture();
  const before = tuple(f.db);
  // No writer is in flight; install a persistent fault on the Native side of the held pair.
  await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
    sqlite.exec(`CREATE TRIGGER fail_restore_harness BEFORE UPDATE OF drain_state
      ON harness_instance_records WHEN NEW.drain_state = 'accepting'
      BEGIN SELECT RAISE(ABORT, 'restore harness update fault'); END`)
  );
  await expect(
    restoreNanoHostSandboxAdmissionIfSafe(f.db, { sandboxRuntimeId }, f.restoreJoin)
  ).rejects.toMatchObject({ code: 'constraint', commit: 'not-committed' });
  expect(tuple(f.db)).toEqual(before);
  // The schema admission on reopen must see the shipped schema, not the injected fault.
  await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
    sqlite.exec('DROP TRIGGER fail_restore_harness')
  );
  expect(await coldTuple(f)).toEqual(before);
});

it.each(['sandbox', 'sessions'] as const)(
  'refuses stale whole-Sandbox %s bindings without changing durable admission',
  async (changed) => {
    const f = await fixture(false, false);
    const before = tuple(f.db);
    await expect(
      claimNanoHostIdleSandboxDrain(
        f.db,
        {
          ...f.claim,
          sandboxBindingRef:
            changed === 'sandbox' ? 'different-sandbox-binding' : sandboxBindingRef,
          bindings:
            changed === 'sessions'
              ? [
                  {
                    launchId: testEntityId('launch', 'stale-drain-session'),
                    harnessHandleId: 'stale-drain-binding',
                    harnessInstanceId: 'restore-harness',
                    harnessBindingRef: 'restore-harness-binding',
                    harnessCompatibilityKey: 'd'.repeat(64),
                    lifecycleState: 'open',
                    nativeHandleDigest: null,
                  },
                ]
              : [],
        },
        f.drainJoin
      )
    ).rejects.toMatchObject({ code: 'sql-failed', commit: 'not-committed' });
    expect(tuple(f.db)).toEqual(before);
    expect(await coldTuple(f)).toEqual(before);
  }
);

it('rolls back the whole-Sandbox drain when the actual native Harness update fails', async () => {
  const f = await fixture(false, false);
  const before = tuple(f.db);
  await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
    sqlite.exec(`CREATE TRIGGER fail_claim_harness BEFORE UPDATE OF drain_state
      ON harness_instance_records WHEN NEW.drain_state = 'draining'
      BEGIN SELECT RAISE(ABORT, 'claim harness update fault'); END`)
  );
  await expect(claimNanoHostIdleSandboxDrain(f.db, f.claim, f.drainJoin)).rejects.toMatchObject({
    code: 'constraint',
    commit: 'not-committed',
  });
  expect(tuple(f.db)).toEqual(before);
  await mutateAdmittedTestNanoHost(f.db, (sqlite) =>
    sqlite.exec('DROP TRIGGER fail_claim_harness')
  );
  expect(await coldTuple(f)).toEqual(before);
});

it.each(['harness', 'sandbox', 'epoch', 'state'] as const)(
  'refuses an idle-capture drain with a changed %s and preserves the tuple',
  async (changed) => {
    const f = await fixture(false, false, true);
    if (changed === 'state')
      await drainNanoHostHarnessAdmission(f.owner, {
        harnessBindingRef: 'restore-harness-binding',
        timestamp,
      });
    const before = tuple(f.db);
    await expect(
      claimNanoHostIdleCaptureDrain(
        f.db,
        {
          ...f.idleClaim,
          harnessBindingRef:
            changed === 'harness' ? 'other-harness-binding' : 'restore-harness-binding',
          sandboxBindingRef: changed === 'sandbox' ? 'other-sandbox-binding' : sandboxBindingRef,
          originPhysicalEpoch: changed === 'epoch' ? 'c'.repeat(64) : physicalEpoch,
        },
        f.owner.harnessTurnLifecycle
      )
    ).rejects.toThrow('Idle capture drain ownership changed.');
    expect(tuple(f.db)).toEqual(before);
    expect(await coldTuple(f)).toEqual(before);
  }
);

it('claims only the exact idle-capture Harness and persists its drain after reopen', async () => {
  const f = await fixture(false, false, true);
  const before = tuple(f.db);
  await claimNanoHostIdleCaptureDrain(
    f.db,
    {
      ...f.idleClaim,
      harnessBindingRef: 'restore-harness-binding',
      sandboxBindingRef,
      originPhysicalEpoch: physicalEpoch,
    },
    f.owner.harnessTurnLifecycle
  );
  const expected = {
    sandbox: before.sandbox,
    harness: before.harness.map((row) => ({ ...(row as object), drain_state: 'draining' })),
  };
  expect(tuple(f.db)).toEqual(expected);
  expect(await coldTuple(f)).toEqual(expected);
});

it('refuses whole-Sandbox drain when the successor attempt lacks its durable B09 selection', async () => {
  const f = await fixture(false, false);
  const ownerUserId = ensureLocalUser(f.db);
  const threadId = testEntityId('th', 'missing-b09-selection-thread');
  const turnId = testEntityId('tu', 'missing-b09-selection-turn');
  const launchId = testEntityId('launch', 'missing-b09-selection-session');
  const attemptId = testEntityId('attempt', 'missing-b09-selection-attempt');
  f.db.sqlite.pragma('query_only = OFF');
  const entry = createSchedulerAdmissionEntry(f.db, {
    backendId: 'nanohost',
    queueEntryId: 'missing-b09-selection-queue',
    requestId: 'missing-b09-selection-request',
    requestedAgentId: 'restore-agent',
    workspaceId: f.workspaceId,
    threadId,
    turnId,
    inputRef: schedulerFixtureInput(f.workspaceId, turnId, 'Successor without B09 selection'),
    triggerActor: { id: ownerUserId, kind: 'user' },
    now: () => timestamp,
  });
  recordTestExecutionAttempt(f.db, {
    entry,
    attemptId,
    launchId,
    inputRef: f.claim.incoming.packageSnapshotId,
    bindingRef: `attempt-binding:${attemptId}`,
    now: () => timestamp,
  });
  f.db.sqlite.pragma('query_only = ON');
  const before = tuple(f.db);
  await expect(
    claimNanoHostIdleSandboxDrain(
      f.db,
      {
        ...f.claim,
        incoming: { ...f.claim.incoming, attemptId, threadId, turnId },
      },
      f.drainJoin
    )
  ).rejects.toMatchObject({ code: 'sql-failed', commit: 'not-committed' });
  expect(tuple(f.db)).toEqual(before);
  expect(await coldTuple(f)).toEqual(before);
});
