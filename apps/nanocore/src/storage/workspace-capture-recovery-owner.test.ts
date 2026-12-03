import { deepStrictEqual } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as storage from '@openkit/storage';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import {
  closeSchedulerExecutionAttemptWithoutEffects,
  requireSchedulerExecutionAttempt,
} from '../runtime/execution-attempt-records.js';
import { readNanoHostWorkspaceCaptureAnchors } from '../runtime/nanohost-capture-anchors.js';
import { restoreNanoHostSandboxAdmissionIfSafe } from '../runtime/nanohost-harness.js';
import { readNanoHostOriginalSandboxBinding } from '../runtime/nanohost-original-placement.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import {
  createAndReserveWorkerStorageAttachment,
  getWorkerStorageParticipant,
  workerStorageDefaultWorkSlotRef,
} from '../runtime/worker-storage-bindings.js';
import {
  publishWorkspaceCapture as acceptWorkspaceCapture,
  claimIdleWorkspaceCapture,
  publishWorkspaceCaptureCompletion,
  publishWorkspaceCaptureRecovery,
} from '../runtime/workspace-capture-publication.js';
import {
  hasPendingWorkspaceCapture,
  listWorkspaceReconciliationRecords,
} from '../runtime/workspace-reconciliation-records.js';
import {
  acceptWorkspaceBaseline,
  authorizeWorkspaceBaselineInitialization,
  PreservedWorkspaceCaptureRefusal,
  preserveRawWorkspaceCapture,
  readRawWorkspaceCapture,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  WorkspaceCaptureRecoveryRequired,
  type WorkspaceCollectionIdentity,
} from '../runtime/workspace-snapshot-chain.js';
import {
  currentAdmittedTestNanoHostOwner,
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import { heldCommit, releaseCommit } from '../test-support/control-native-transport.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  type CoreDb,
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  serverStoragePath,
  type WorkspaceDb,
} from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { WorkspaceCaptureAnchorSchema } from './workspace-capture-codecs.js';
import { applyWorkspaceCaptureInDb } from './workspace-capture-native.js';
import { nativeProductScope } from './workspace-file-records.js';

// Existing instrument wraps the real Worker and observes its actual SQLite FULL COMMIT.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  const { nativeCommitWorker } = await import('../test-support/control-native-transport.js');
  return { ...actual, Worker: nativeCommitWorker(actual.Worker) };
});

const roots: string[] = [];
const handles: (CoreDb | WorkspaceDb)[] = [];
const base = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};
const head = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
const timestamp = '2026-07-08T00:00:00.000Z';

afterEach(async () => {
  for (const db of handles) if (db.sqlite.open && db.sqlite.readonly) db.sqlite.close();
  await shutdownControlStoreWorkerClient();
  for (const db of handles.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Builds original attachment, package, Turn and backend provenance through their actual owners. */
async function fixture(bytes = Buffer.from('original captured work\n')) {
  const root = mkdtempSync(join(tmpdir(), 'capture-recovery-owner-'));
  roots.push(root);
  const coreDb = openCoreDb(root);
  handles.push(coreDb);
  applyMigrations(coreDb);
  const userId = ensureLocalUser(coreDb);
  const store = await createDemoStore({ dataRoot: root, knowledge: [] });
  await shutdownControlStoreWorkerClient();
  recordWorkspaceOwnerMembership({ coreDb, workspaceId: DEMO_WORKSPACE_ID, ownerUserId: userId });
  // The existing AEP fixture's scalar image/snapshot preparation owns this stopped-writer phase.
  await shutdownControlStoreWorkerClient();
  const db = openWorkspaceDb(root, DEMO_WORKSPACE_ID);
  handles.push(db);
  const pkg = await recordTestAgentEnvironmentPackage(db, {
    coreDb,
    suffix: 'capture_recovery_owner',
    threadId: DEMO_THREAD_ID,
    triggerActor: { kind: 'user', id: userId },
    workspaceInputIds: [],
  });
  await store.createAgentSession({
    id: pkg.scope.agentSessionId,
    agentId: pkg.agent.agentId,
    workspaceId: db.workspaceId,
    threadId: pkg.scope.threadId,
    status: 'busy',
    message: null,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await store.createTurn(
    db.workspaceId,
    pkg.scope.threadId,
    'Capture original work',
    pkg.scope.triggerActor,
    null,
    {
      turnId: pkg.scope.turnId,
      agentId: pkg.agent.agentId,
      agentSessionId: pkg.scope.agentSessionId,
      startedAt: timestamp,
    }
  );
  const target = await transitionTestNativeRuntimeTargetFields('allocate', coreDb, {
    deploymentId: readDataRootLayoutMarker(root).deploymentId,
    identityId: 'capture-owner',
    targetId: 'capture-owner',
    observedAt: timestamp,
  });
  const readyTarget = await transitionTestNativeRuntimeTargetFields('ready', coreDb, {
    ...target,
    ready: true,
    freshEmpty: true,
    predecessorFenced: true,
    physicalEpoch: testEntityId('hepoch', 'capture-recovery-owner'),
    observedAt: timestamp,
  });
  const entry = await createTestQueueEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: pkg.scope.triggerActor,
    profileRef: pkg.agent.profileId,
    queueEntryId: 'capture-owner',
    requestedAgentId: pkg.agent.agentId,
    workspaceId: db.workspaceId,
    threadId: pkg.scope.threadId,
    turnId: pkg.scope.turnId,
    text: 'Capture original work',
    now: () => timestamp,
  });
  const attempt = recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: testEntityId('attempt', 'capture-recovery-owner'),
    agentSessionId: pkg.scope.agentSessionId,
    inputRef: pkg.snapshotId,
    bindingRef: 'capture-owner-binding',
    sessionCompatibilityKey: 'fixture',
    now: () => timestamp,
  });
  await openNativeWorkspace(db);
  const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
  const authorizeContributor: NonNullable<
    Parameters<typeof createAndReserveWorkerStorageAttachment>[2]
  >['authorizeContributor'] = (contributor) =>
    resolveWorkspaceMembershipRelation(
      coreDb,
      contributor.workspaceId,
      contributor.responsibleUserId
    ) !== null;
  const binding = await createAndReserveWorkerStorageAttachment(
    coreDb,
    {
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      agentSessionId: pkg.scope.agentSessionId,
      workspaceId: db.workspaceId,
      threadId: pkg.scope.threadId,
      responsibleUserId: userId,
      purpose: 'work',
      now: timestamp,
      layout: {
        family: null,
        version: null,
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        platform: { architecture: 'arm64', os: 'linux' },
        targets: [{ target: '/workspace' }],
      },
      authorizeContributor,
    },
    {
      attemptId: attempt.attemptId,
      target: readyTarget,
      read: owner.read,
      write: owner.writeStorageAttachment,
      authorizeContributor,
      isCurrentAttempt: () =>
        requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
      // Explicit metadata exercises A4's writer, not provider delivery or physical retirement.
      placement: {
        createOperationId: 'capture-owner-create',
        createPayloadDigest: `sha256:${'a'.repeat(64)}`,
        createPrincipalRef: 'capture-owner-principal',
        createDeadline: '2099-09-10T01:00:00.000Z',
        providerGatewayRef: 'capture-owner-gateway',
        providerWorkspace: 'capture-owner-workspace',
        providerMappingVersion: 1,
        providerRequestUuid: null,
        projection: {
          sandboxBindingRef: 'capture-owner-sandbox-binding',
          sandboxIntegrationBindingRef: 'capture-owner-integration-binding',
          sandboxCompatibilityKey: `sha256:${'1'.repeat(64)}`,
          imageDigest: `sha256:${'2'.repeat(64)}`,
          environmentClass: 'fixture',
          maxOpenSessions: 2,
          maxHarnesses: 2,
          maxActiveTurns: 1,
        },
      },
    }
  );
  const participant = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getWorkerStorageParticipant({ sqlite }, { admissionAttemptId: attempt.attemptId })
  );
  if (!participant) throw new Error('Worker storage original participant is unavailable.');
  expect(participant).toMatchObject({
    storageRef: binding.storageRef,
    attachmentGeneration: binding.attachmentGeneration,
    agentSessionId: pkg.scope.agentSessionId,
    workspaceId: db.workspaceId,
    threadId: pkg.scope.threadId,
    workSlotRef: workerStorageDefaultWorkSlotRef(db.workspaceId, pkg.scope.threadId),
    releaseProofRef: null,
  });
  const workSlot = participant.workSlotRef;
  await store.updateAgentSession(pkg.scope.agentSessionId, {
    retainedStorage: {
      storageRef: binding.storageRef,
      workSlotRef: workSlot,
      attachmentGeneration: binding.attachmentGeneration,
    },
  });
  const packageHash = createHash('sha256').update(pkg.snapshotId).digest('hex');
  const backendSessionId = `nh-${'1'.repeat(16)}-${packageHash.slice(0, 16)}`;
  const anchor = await recordWorkerBackendSessionMaterializing(coreDb, {
    backendVersion: null,
    backendLineage: { kind: 'reference', imageRef: 'worker:test' },
    identity: {
      agentSessionId: pkg.scope.agentSessionId,
      packageSnapshotId: pkg.snapshotId,
      backendKind: pkg.backend.preferred,
      backendSessionId,
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: 'server/runtime/worker-backend-sessions/capture-owner',
      transientProviderInstanceId: null,
    },
    lineage: {
      workspaceId: db.workspaceId,
      threadId: pkg.scope.threadId,
      turnId: pkg.scope.turnId,
    },
    sandboxBindingRef: attempt.bindingRef!,
    now: () => timestamp,
  });
  const identity: WorkspaceCollectionIdentity = {
    workspaceId: db.workspaceId,
    threadId: pkg.scope.threadId,
    turnId: pkg.scope.turnId,
    agentSessionId: pkg.scope.agentSessionId,
    packageSnapshotId: pkg.snapshotId,
    storageRef: binding.storageRef,
    scopeDigest: binding.scopeDigest,
    workSlot,
    attachmentGeneration: binding.attachmentGeneration,
    sandboxId: binding.sandboxId,
    collectionId: `turn-end-${packageHash}`,
  };
  const baselineIdentity = { ...identity, collectionId: 'baseline' };
  authorizeWorkspaceBaselineInitialization(db, baselineIdentity);
  acceptWorkspaceBaseline(db, baselineIdentity, base, base.tree);
  const staging = join(root, 'server', 'runtime', 'capture-staging');
  mkdirSync(staging, { recursive: true });
  const stagedPath = join(staging, 'complete');
  writeFileSync(stagedPath, bytes);
  const source = await preserveRawWorkspaceCapture({
    dataRoot: root,
    identity,
    staged: { path: stagedPath, bytes },
    admission: new FileStorageAdmission(root, () => 1_000_000n),
    result: {
      outcome: 'candidate',
      head,
      previousHead: base,
      acceptedBase: base,
      unstable: false,
      sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      byteLength: bytes.length,
    },
  });
  return { root, coreDb, db, store, pkg, anchor, identity, bytes, source, target, readyTarget };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Settles original capture metadata without creating a Harness or sending an external command. */
async function admitRenameSandbox(f: Fixture) {
  const owner = currentAdmittedTestNanoHostOwner(f.coreDb)!;
  const original = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    readNanoHostOriginalSandboxBinding(
      { sqlite },
      {
        storageRef: f.identity.storageRef,
        workSlotRef: f.identity.workSlot,
        attachmentGeneration: f.identity.attachmentGeneration,
      }
    )
  );
  if (!original) throw new Error('Rename fixture lacks its admitted original placement.');
  await acceptWorkspaceCapture(f.db, f.identity, f.source.result, f.source.candidate, f.source);
  // This attempt has no submitted operation or external receiver. Metadata is not a physical release proof.
  closeSchedulerExecutionAttemptWithoutEffects(f.coreDb, {
    attemptId: f.anchor.attemptId,
    noOutstandingEffects: true,
    cause: 'rename fixture has no external delivery',
    now: () => timestamp,
  });
  const projection = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
    sqlite
      .prepare(
        'SELECT sandbox_compatibility_key AS sandboxCompatibilityKey, updated_at AS updatedAt FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
      )
      .get(original.placement.sandboxRuntimeId)
  ) as { sandboxCompatibilityKey: string; updatedAt: string };
  const target = {
    targetId: f.readyTarget.targetId,
    identityId: f.readyTarget.identityId,
    deploymentId: f.readyTarget.deploymentId,
    connectionGeneration: f.readyTarget.connectionGeneration,
    physicalEpoch: f.readyTarget.physicalEpoch,
  };
  return { owner, original, projection, target };
}

type RenameSandbox = Awaited<ReturnType<typeof admitRenameSandbox>>;

/** Reads the actual canonical row values after the public lifecycle owner's FULL acknowledgement. */
function renameDrainStates(f: Fixture, h: RenameSandbox) {
  return readAdmittedTestNanoHost(f.coreDb, (sqlite) => ({
    sandbox: sqlite
      .prepare(
        'SELECT origin_host_epoch_id AS epoch, drain_state AS drain FROM sandbox_runtime_records WHERE sandbox_runtime_id=?'
      )
      .get(h.original.placement.sandboxRuntimeId),
    harnesses: sqlite
      .prepare(
        'SELECT drain_state AS drain FROM harness_instance_records WHERE sandbox_runtime_id=? ORDER BY harness_instance_id'
      )
      .all(h.original.placement.sandboxRuntimeId),
  }));
}

/** Original reversible claim input; this is not a retirement, release or absence proof. */
function renameDrainInput(f: Fixture, h: RenameSandbox) {
  return {
    sandboxRuntimeId: h.original.placement.sandboxRuntimeId,
    sandboxBindingRef: h.original.sandboxBindingRef,
    sandboxCompatibilityKey: h.projection.sandboxCompatibilityKey,
    runtimeTargetId: h.original.retirementTarget.runtimeTargetId,
    originPhysicalEpoch: h.original.retirementTarget.originHostEpochId,
    physicalAbsent: false,
    timestamp: '2026-07-08T00:00:01.000Z',
    incoming: {
      workspaceId: f.identity.workspaceId,
      threadId: f.identity.threadId,
      turnId: f.identity.turnId,
      packageSnapshotId: f.identity.packageSnapshotId,
      backendId: 'nanohost',
    },
    bindings: [],
  };
}

/** Joins the acknowledged Workspace writer used by attachment and capture publication. */
async function openNativeWorkspace(db: WorkspaceDb) {
  const scope = nativeProductScope(db.dataRoot, { kind: 'workspace', workspaceId: db.workspaceId });
  await getControlStoreWorkerClient().open({
    database: `workspace:${scope.path}`,
    path: scope.path,
    dataRoot: db.dataRoot,
    create: false,
    initialize: 'workspace',
    productOwner: scope.owner,
    contentMount: scope.contentMount,
  });
}

/** Opens the exact native physical owner before making Main query-only. */
async function openNative(f: Fixture) {
  await openNativeWorkspace(f.db);
  f.db.sqlite.pragma('query_only = ON');
  expect(f.db.sqlite.pragma('query_only', { simple: true })).toBe(1);
}

/** Observes the original immutable files without producing source or acceptance authority. */
function rawBytes(f: Fixture) {
  const root = join(
    f.root,
    'workspaces',
    f.db.workspaceId,
    'evidence',
    'backend',
    'workspace-capture',
    f.identity.collectionId
  );
  return ['complete', 'collection.json'].map((name) => readFileSync(join(root, name)));
}

/** Observes all members of the existing Workspace capture and recovery SQL families. */
function rows(db: WorkspaceDb) {
  return Object.fromEntries(
    [
      'workspace_snapshot_cursors',
      'workspace_snapshot_collections',
      'workspace_reconciliation_records',
      'evidence_bundles',
    ].map((table) => [table, db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])
  );
}

/** Stops the actual writer before opening a cold query-only reader without migration. */
async function cold(f: Fixture) {
  await shutdownControlStoreWorkerClient();
  f.db.sqlite.close();
  const db = openWorkspaceReadDb(f.root, f.db.workspaceId);
  handles.push(db);
  return db;
}

it('reads an empty capture-anchor set from the canonical Sandbox baseline without Harness links', async () => {
  const f = await fixture();
  const h = await admitRenameSandbox(f);
  const before = renameDrainStates(f, h);
  expect(before).toEqual({
    sandbox: { epoch: f.readyTarget.physicalEpoch, drain: 'draining' },
    harnesses: [],
  });
  let anchors: ReturnType<typeof readNanoHostWorkspaceCaptureAnchors> | undefined;
  expect(() => {
    anchors = readAdmittedTestNanoHost(f.coreDb, (sqlite) =>
      readNanoHostWorkspaceCaptureAnchors({ sqlite }, h.original.sandboxBindingRef)
    );
  }).not.toThrow();
  expect(anchors).toEqual([]);
  expect(renameDrainStates(f, h)).toEqual(before);
});

it('refuses a Harness-free idle Sandbox through the canonical baseline reader without changing its claim', async () => {
  const f = await fixture();
  const h = await admitRenameSandbox(f);
  const input = renameDrainInput(f, h);
  const before = renameDrainStates(f, h);
  // #951, p1-a9-rename: the outer client currently erases idle-claim refusals.
  // Exercise the public Native entry in its required Worker domain on the stopped private root.
  // Replace this local Worker only after A8 preserves that refusal across its public facade.
  await shutdownControlStoreWorkerClient();
  const worker = new Worker(
    `
    void (async () => {
      const { parentPort, workerData } = require('node:worker_threads');
      const Database = require(workerData.sqliteModule);
      const [native, db, codecs] = await Promise.all(workerData.modules.map((url) => import(url)));
      const core = db.openCoreReadDb(workerData.root);
      const sqlite = new Database(workerData.path, { fileMustExist: true });
      sqlite.pragma('synchronous = FULL');
      try {
        sqlite.transaction(() => native.applyControlHarnessLifecycle(
          { sqlite }, workerData.input, { coreDb: core, idleSandbox: workerData.authority }
        )).immediate();
        parentPort.postMessage({ state: 'accepted' });
      } catch (error) {
        parentPort.postMessage(error instanceof codecs.HarnessLifecycleRefusal
          ? { state: 'refused', message: error.message } : { state: 'failed' });
      } finally {
        sqlite.close();
        core.sqlite.close();
        parentPort.close();
      }
    })();
  `,
    {
      eval: true,
      workerData: {
        root: f.root,
        path: serverStoragePath(f.root, 'nanohost'),
        sqliteModule: createRequire(import.meta.url).resolve('better-sqlite3'),
        modules: ['harness-lifecycle-native', 'db', 'harness-lifecycle-codecs'].map(
          (name) => new URL(`../../dist/storage/${name}.js`, import.meta.url).href
        ),
        input: { ...input, kind: 'sandbox.claim-idle-drain' },
        authority: { target: h.target },
      },
    }
  );
  const exited = once(worker, 'exit');
  try {
    const [result] = await once(worker, 'message');
    await exited;
    expect(result).toEqual({
      state: 'refused',
      message: 'NanoHost idle Sandbox eviction changed before drain claim.',
    });
  } finally {
    await worker.terminate();
    await openAdmittedTestNanoHost(f.coreDb);
  }
  expect(renameDrainStates(f, h)).toEqual(before);
});

it('holds an unmatched Sandbox restore through the canonical baseline reader', async () => {
  const f = await fixture();
  const h = await admitRenameSandbox(f);
  const before = renameDrainStates(f, h);
  const claimedAt = new Date(Date.parse(h.projection.updatedAt) + 1).toISOString();
  await expect(
    restoreNanoHostSandboxAdmissionIfSafe(
      f.coreDb,
      { sandboxRuntimeId: h.original.placement.sandboxRuntimeId },
      {
        write: h.owner.writeIdleHarnessDrain,
        authority: {
          target: h.target,
          rollback: { sandboxBindingRef: h.original.sandboxBindingRef, claimedAt },
        },
      }
    )
  ).resolves.toBeUndefined();
  expect(renameDrainStates(f, h)).toEqual(before);
});

it('accepts original raw capture with Main query-only, exact replay and cold receipt bytes', async () => {
  const f = await fixture();
  const raw = rawBytes(f);
  await openNative(f);
  // Core Storage / SQLite Layers: pre-move RED is actual Main INSERT READONLY, wrapped as proved body refusal.
  const receipt = await acceptWorkspaceCapture(
    f.db,
    f.identity,
    f.source.result,
    f.source.candidate,
    f.source
  );
  expect(receipt.candidate).toEqual(f.bytes);
  expect(receipt.identity).toEqual(f.identity);
  expect(readWorkspaceCollection(f.db, f.identity)).toEqual(receipt);
  expect(readWorkspaceSnapshotCursor(f.db, f.identity)).toEqual({
    acceptedBase: base,
    head,
    acceptedCommit: null,
  });
  const committed = rows(f.db);
  expect(
    await acceptWorkspaceCapture(f.db, f.identity, f.source.result, f.source.candidate, f.source)
  ).toEqual(receipt);
  expect(rows(f.db)).toEqual(committed);
  // A proved body refusal keeps its original class; it does not claim an unknown transport result.
  await expect(async () =>
    acceptWorkspaceCapture(
      f.db,
      f.identity,
      { ...f.source.result, unstable: true },
      f.source.candidate,
      f.source
    )
  ).rejects.toBeInstanceOf(PreservedWorkspaceCaptureRefusal);
  expect(rows(f.db)).toEqual(committed);
  expect(await readRawWorkspaceCapture(f.root, f.identity)).toEqual(f.source);
  expect(rawBytes(f)).toEqual(raw);
  const reader = await cold(f);
  expect(rows(reader)).toEqual(committed);
  expect(readWorkspaceCollection(reader, f.identity)).toEqual(receipt);
});

it('normalizes original recovery from actual attachment proof and resolves only the exact accepted receipt', async () => {
  const f = await fixture();
  const raw = rawBytes(f);
  await openNative(f);
  // Pre-move RED must be Main evidence/reconciliation INSERT READONLY after real original-attachment proof.
  expect(await hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).toBe(true);
  const records = listWorkspaceReconciliationRecords(f.db, f.db.workspaceId);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    stateAfter: 'requires-human',
    retentionDecision: 'retain-backend',
    backendHandleSummary: { identity: f.identity, candidateDigest: f.source.result.sha256 },
  });
  const bundles = listStoredWorkspaceEvidenceBundles(f.db, f.db.workspaceId);
  expect(bundles).toHaveLength(1);
  expect(records[0]!.evidenceBundleIds).toEqual([bundles[0]!.id]);
  expect(bundles[0]).toMatchObject({
    sourceKind: 'workspace-capture-raw',
    retentionClass: 'restricted-raw',
    sensitivityClass: 'restricted',
    contentDigests: [f.source.result.sha256],
  });
  const recovery = rows(f.db);
  expect(await hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).toBe(true);
  expect(rows(f.db)).toEqual(recovery);
  const receipt = await acceptWorkspaceCapture(
    f.db,
    f.identity,
    f.source.result,
    f.source.candidate,
    f.source
  );
  expect(await hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).toBe(false);
  const resolved = listWorkspaceReconciliationRecords(f.db, f.db.workspaceId);
  expect(resolved).toHaveLength(1);
  expect(resolved[0]).toMatchObject({
    id: records[0]!.id,
    stateAfter: 'recovered',
    requiredHumanDecision: null,
    retentionDecision: 'teardown-backend',
    finishedAt: receipt.result.collectedAt,
  });
  const committed = rows(f.db);
  expect(await hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).toBe(false);
  expect(rows(f.db)).toEqual(committed);
  expect(rawBytes(f)).toEqual(raw);
  const reader = await cold(f);
  expect(rows(reader)).toEqual(committed);
  expect(readWorkspaceCollection(reader, f.identity)).toEqual(receipt);
});

it('recovers original capture after target closure and Native owner shutdown/reopen', async () => {
  const f = await fixture();
  await transitionTestNativeRuntimeTargetFields('close', f.coreDb, {
    targetId: f.target.targetId,
    closedGeneration: f.target.connectionGeneration,
    authoritativeGeneration: null,
    observedAt: timestamp,
  });
  await shutdownControlStoreWorkerClient();
  await openAdmittedTestNanoHost(f.coreDb);
  expect(await hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).toBe(true);
  expect(listWorkspaceReconciliationRecords(f.db, f.db.workspaceId)[0]).toMatchObject({
    backendHandleSummary: { identity: f.identity, candidateDigest: f.source.result.sha256 },
  });
  expect(await readRawWorkspaceCapture(f.root, f.identity)).toEqual(f.source);
});

it('refuses an unadmitted backend binding before reading capture bytes or publishing recovery', async () => {
  const f = await fixture();
  const before = rows(f.db);
  const read = vi.spyOn(storage, 'readCanonicalFile');
  try {
    await expect(
      hasPendingWorkspaceCapture(f.coreDb, f.db, {
        ...f.anchor,
        sandboxBindingRef: 'unadmitted-original-binding',
      })
    ).rejects.toThrow();
    expect(read.mock.calls.filter(([path]) => path.endsWith('/complete'))).toHaveLength(0);
    expect(rows(f.db)).toEqual(before);
  } finally {
    read.mockRestore();
  }
});

it('refuses capture recovery for another Sandbox at the native recovery owner', async () => {
  const f = await fixture();
  const before = rows(f.db);
  const native = new Database(serverStoragePath(f.root, 'nanohost'), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    expect(() =>
      applyWorkspaceCaptureInDb(
        f.db,
        {
          action: 'recover',
          anchor: WorkspaceCaptureAnchorSchema.strip().parse(f.anchor),
          identity: { ...f.identity, sandboxId: testEntityId('sbx', 'foreign-capture-owner') },
          source: null,
        },
        null,
        { core: f.coreDb, native }
      )
    ).toThrow('Workspace capture original placement is unavailable or changed.');
    expect(rows(f.db)).toEqual(before);
  } finally {
    native.close();
  }
});

it.each(['claim', 'recover', 'complete', 'accept'] as const)(
  'preserves the typed original-placement hold through public %s without Workspace changes',
  async (stage) => {
    const f = await fixture();
    await openNative(f);
    const before = rows(f.db);
    const identity = {
      ...f.identity,
      sandboxId: testEntityId('sbx', 'foreign-public-capture-owner'),
    };
    const publication = {
      claim: () => claimIdleWorkspaceCapture(f.db, f.anchor, identity),
      recover: () => publishWorkspaceCaptureRecovery(f.db, f.anchor, identity, null),
      complete: () => publishWorkspaceCaptureCompletion(f.db, f.anchor, identity, null),
      accept: () =>
        acceptWorkspaceCapture(f.db, identity, { outcome: 'no_new_head', unstable: false }, null),
    };
    const error = await publication[stage]().then(
      () => null,
      (error: unknown) => error
    );
    expect(rows(f.db)).toEqual(before);
    expect(error).toBeInstanceOf(WorkspaceCaptureRecoveryRequired);
    expect(error).toHaveProperty(
      'message',
      'Workspace capture original placement is unavailable or changed.'
    );
  }
);

it('rolls back the complete recovery index on late native refusal while retaining original raw evidence', async () => {
  const f = await fixture();
  await shutdownControlStoreWorkerClient();
  f.db.sqlite.exec(`CREATE TRIGGER reject_capture_recovery BEFORE INSERT ON workspace_reconciliation_records
    BEGIN SELECT RAISE(ABORT, 'capture recovery publication fault'); END`);
  const before = rows(f.db);
  const raw = rawBytes(f);
  // Recovery now joins the original Core proof peer as well as NanoHost after shutdown.
  await openAdmittedTestNanoHost(f.coreDb);
  await openNative(f);
  // Definite native constraint is redacted; original Main READONLY is the intended pre-move RED.
  await expect(hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).rejects.toMatchObject({
    code: 'constraint',
    commit: 'not-committed',
    message: 'Control database writer operation failed.',
  });
  expect(rows(f.db)).toEqual(before);
  expect(listWorkspaceReconciliationRecords(f.db, f.db.workspaceId)).toEqual([]);
  expect(listStoredWorkspaceEvidenceBundles(f.db, f.db.workspaceId)).toEqual([]);
  expect(readWorkspaceCollection(f.db, f.identity)).toBeNull();
  expect(readWorkspaceSnapshotCursor(f.db, f.identity)).toEqual({
    acceptedBase: base,
    head: base,
    acceptedCommit: null,
  });
  expect(await readRawWorkspaceCapture(f.root, f.identity)).toEqual(f.source);
  expect(rawBytes(f)).toEqual(raw);
  const reader = await cold(f);
  expect(rows(reader)).toEqual(before);
});

it('accepts preserved source larger than one MiB with exact bytes, replay and cold receipt', async () => {
  // RawWorkspaceCapture permits 256 MiB; moving publication cannot reduce that admitted byte range.
  const bytes = Buffer.alloc(1024 * 1024 + 1, 0x61);
  const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
  const f = await fixture(bytes);
  expect(f.source.identity).toEqual(f.identity);
  expect(f.source.result).toMatchObject({ byteLength: bytes.length, sha256: digest });
  deepStrictEqual(f.source.candidate, bytes);
  deepStrictEqual(await readRawWorkspaceCapture(f.root, f.identity), f.source);
  const raw = rawBytes(f);
  deepStrictEqual(raw[0], bytes);
  await openNative(f);
  // Pre-move RED is the actual Main collection INSERT READONLY after admitted raw publication.
  const receipt = await acceptWorkspaceCapture(
    f.db,
    f.identity,
    f.source.result,
    f.source.candidate,
    f.source
  );
  expect(receipt.identity).toEqual(f.identity);
  expect(receipt.result).toMatchObject({ byteLength: bytes.length, sha256: digest });
  deepStrictEqual(receipt.candidate, bytes);
  expect(readWorkspaceSnapshotCursor(f.db, f.identity)).toEqual({
    acceptedBase: base,
    head,
    acceptedCommit: null,
  });
  const committed = rows(f.db);
  deepStrictEqual(
    await acceptWorkspaceCapture(f.db, f.identity, f.source.result, f.source.candidate, f.source),
    receipt
  );
  deepStrictEqual(rows(f.db), committed);
  deepStrictEqual(await readRawWorkspaceCapture(f.root, f.identity), f.source);
  deepStrictEqual(rawBytes(f), raw);
  const reader = await cold(f);
  deepStrictEqual(rows(reader), committed);
  const retained = readWorkspaceCollection(reader, f.identity);
  deepStrictEqual(retained, receipt);
  deepStrictEqual(retained?.candidate, bytes);
  expect(retained?.result).toMatchObject({ byteLength: bytes.length, sha256: digest });
});

it('retains the exact large source through native admission BUSY and discovers recovery after cold reopen', async () => {
  const bytes = Buffer.alloc(1024 * 1024 + 1, 0xa7);
  const f = await fixture(bytes);
  const before = rows(f.db);
  const raw = rawBytes(f);
  deepStrictEqual(raw[0], bytes);
  await openNative(f);
  const blocker = openWorkspaceDb(f.root, f.db.workspaceId);
  handles.push(blocker);
  const posted = vi.spyOn(Worker.prototype, 'postMessage');
  try {
    // The physical owner begins with IMMEDIATE. This real competing writer
    // therefore proves admission BUSY before the capture SQL body, not INSERT BUSY.
    blocker.sqlite.exec('BEGIN IMMEDIATE');
    const refused = acceptWorkspaceCapture(
      f.db,
      f.identity,
      f.source.result,
      f.source.candidate,
      f.source
    );
    await expect(refused).rejects.toMatchObject({ code: 'busy', commit: 'not-committed' });
    await expect(refused).rejects.not.toBeInstanceOf(PreservedWorkspaceCaptureRefusal);
    expect(
      posted.mock.calls.filter(
        ([request]) =>
          request.operation === 'workspace-capture' && request.input.action === 'accept'
      )
    ).toHaveLength(1);
    expect(f.db.sqlite.pragma('query_only', { simple: true })).toBe(1);
    deepStrictEqual(rows(f.db), before);
    deepStrictEqual(await readRawWorkspaceCapture(f.root, f.identity), f.source);
    deepStrictEqual(rawBytes(f), raw);
  } finally {
    if (blocker.sqlite.inTransaction) blocker.sqlite.exec('ROLLBACK');
    blocker.sqlite.close();
    posted.mockRestore();
  }

  const reader = await cold(f);
  deepStrictEqual(rows(reader), before);
  expect(readWorkspaceCollection(reader, f.identity)).toBeNull();
  expect(readWorkspaceSnapshotCursor(reader, f.identity)).toEqual({
    acceptedBase: base,
    head: base,
    acceptedCommit: null,
  });
  deepStrictEqual(await readRawWorkspaceCapture(f.root, f.identity), f.source);
  deepStrictEqual(rawBytes(f), raw);

  // Workspace Synchronization recovers the preserved original source. It does
  // not recollect bytes, accept the failed publication or advance its cursor.
  await openAdmittedTestNanoHost(f.coreDb);
  expect(await hasPendingWorkspaceCapture(f.coreDb, reader, f.anchor)).toBe(true);
  const records = listWorkspaceReconciliationRecords(reader, reader.workspaceId);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    stateAfter: 'requires-human',
    retentionDecision: 'retain-backend',
    backendHandleSummary: { identity: f.identity, candidateDigest: f.source.result.sha256 },
  });
  const bundles = listStoredWorkspaceEvidenceBundles(reader, reader.workspaceId);
  expect(bundles).toHaveLength(1);
  expect(records[0]!.evidenceBundleIds).toEqual([bundles[0]!.id]);
  expect(bundles[0]).toMatchObject({ contentDigests: [f.source.result.sha256] });
  expect(readWorkspaceCollection(reader, f.identity)).toBeNull();
  expect(readWorkspaceSnapshotCursor(reader, f.identity)).toEqual({
    acceptedBase: base,
    head: base,
    acceptedCommit: null,
  });
  deepStrictEqual(await readRawWorkspaceCapture(f.root, f.identity), f.source);
  deepStrictEqual(rawBytes(f), raw);
  reader.sqlite.close();
  await shutdownControlStoreWorkerClient();
  const recovered = openWorkspaceReadDb(f.root, reader.workspaceId);
  handles.push(recovered);
  expect(listWorkspaceReconciliationRecords(recovered, recovered.workspaceId)).toEqual(records);
  expect(listStoredWorkspaceEvidenceBundles(recovered, recovered.workspaceId)).toEqual(bundles);
  expect(readWorkspaceCollection(recovered, f.identity)).toBeNull();
});

it('retains unknown delivery after actual capture FULL commit loses its real Worker reply', async () => {
  const f = await fixture();
  const raw = rawBytes(f);
  await openNative(f);
  const database = `workspace:${
    nativeProductScope(f.root, {
      kind: 'workspace',
      workspaceId: f.db.workspaceId,
    }).path
  }`;
  const posted = vi.spyOn(Worker.prototype, 'postMessage');
  let reachedFull = false;
  let beforeFullFailure: unknown;
  try {
    const held = await heldCommit(2, async () => {
      try {
        return await acceptWorkspaceCapture(
          f.db,
          f.identity,
          f.source.result,
          f.source.candidate,
          f.source
        );
      } catch (error) {
        beforeFullFailure = error;
        throw error;
      }
    });
    reachedFull = true;
    // The real owner has committed this exact tuple, but its public caller has no reply.
    const receipt = readWorkspaceCollection(f.db, f.identity);
    expect(receipt?.identity).toEqual(f.identity);
    expect(receipt?.candidate).toEqual(f.bytes);
    expect(receipt?.result).toMatchObject({
      sha256: f.source.result.sha256,
      byteLength: f.bytes.length,
    });
    expect(readWorkspaceSnapshotCursor(f.db, f.identity)).toEqual({
      acceptedBase: base,
      head,
      acceptedCommit: null,
    });
    const committed = rows(f.db);
    expect(rawBytes(f)).toEqual(raw);
    // Existing worker-client test method: each real postMessage call records its actual host.
    // Opening finished before the spy; this scope has only this capture's in-flight operation.
    const capturePosts = posted.mock.calls.flatMap(([request], index) =>
      request.database === database && request.operation !== 'physical-forecast'
        ? [posted.mock.contexts[index]]
        : []
    );
    expect(capturePosts.length).toBeGreaterThan(0);
    expect(new Set(capturePosts).size).toBe(1);
    const failedHost = capturePosts[0] as Worker;
    await failedHost.terminate();
    const failure = await held.result.catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'unavailable', commit: 'unknown' });
    expect(failure).not.toBeInstanceOf(PreservedWorkspaceCaptureRefusal);
    expect(
      posted.mock.calls.filter(
        ([request]) => request.database === database && request.operation !== 'physical-forecast'
      )
    ).toHaveLength(capturePosts.length);
    expect(rows(f.db)).toEqual(committed);
    expect(await readRawWorkspaceCapture(f.root, f.identity)).toEqual(f.source);
    expect(rawBytes(f)).toEqual(raw);
    const reader = await cold(f);
    expect(rows(reader)).toEqual(committed);
    expect(readWorkspaceCollection(reader, f.identity)).toEqual(receipt);
  } catch (error) {
    if (!reachedFull && beforeFullFailure)
      throw new AggregateError(
        [beforeFullFailure, error],
        'Original capture did not reach its native FULL reply boundary.',
        { cause: beforeFullFailure }
      );
    throw error;
  } finally {
    releaseCommit();
    posted.mockRestore();
  }
});
