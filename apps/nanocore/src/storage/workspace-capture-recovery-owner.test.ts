import { deepStrictEqual } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { listStoredWorkspaceEvidenceBundles } from '../evidence-bundles.js';
import { recordWorkerBackendSessionMaterializing } from '../runtime/worker-backend-sessions.js';
import { createAndReserveWorkerStorageAttachment } from '../runtime/worker-storage-bindings.js';
import { publishWorkspaceCapture as acceptWorkspaceCapture } from '../runtime/workspace-capture-publication.js';
import {
  hasPendingWorkspaceCapture,
  listWorkspaceReconciliationRecords,
  recordWorkspaceCaptureRecovery,
  resolveWorkspaceReconciliationRecord,
  verifyWorkspaceCaptureAtGateInDb,
  verifyWorkspaceCaptureSourcesAtGate,
} from '../runtime/workspace-reconciliation-records.js';
import {
  acceptWorkspaceBaseline,
  authorizeWorkspaceBaselineInitialization,
  PreservedWorkspaceCaptureRefusal,
  preserveRawWorkspaceCapture,
  readRawWorkspaceCapture,
  readWorkspaceCollection,
  readWorkspaceSnapshotCursor,
  type WorkspaceCollectionIdentity,
} from '../runtime/workspace-snapshot-chain.js';
import {
  currentAdmittedTestNanoHostOwner,
  reopenAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { recordTestAgentEnvironmentPackage } from '../test-support/agent-environment.js';
import {
  controlWorkerRequest,
  expectOnlyReattachAndReads,
  heldCommit,
  releaseCommit,
} from '../test-support/control-native-transport.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { transitionTestNativeRuntimeTargetFields } from '../test-support/native-environment.js';
import {
  fixtureSandboxIdentity as nanoHostBackendSessionId,
  nanoHostIncarnationIdFromBackendSessionId as nanoHostSandboxIdFromBackendSessionId,
} from '../test-support/sandbox-identity.js';
import { testVolumeAllocation } from '../test-support/sandbox-volume-fixture.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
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
  type WorkspaceDb,
} from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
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

/** The v101 command frame carries workspace-capture inside `command`, not as a bare request. */
function workspaceCaptureCommand(value: unknown): value is {
  kind: 'core-write-command';
  operation: string;
  database?: string;
  command: { operation?: string; database?: string; input?: { action?: string } };
} {
  if (value === null || typeof value !== 'object') return false;
  const frame = value as { kind?: unknown; command?: unknown };
  return (
    frame.kind === 'core-write-command' &&
    frame.command !== null &&
    typeof frame.command === 'object'
  );
}

function isWorkspaceCapturePost(value: unknown, database?: string): boolean {
  if (!workspaceCaptureCommand(value)) return false;
  return (
    value.operation === 'workspace-capture' &&
    value.command.operation === 'workspace-capture' &&
    (database === undefined || value.database === database)
  );
}

function isWorkspaceCaptureAccept(value: unknown): boolean {
  return (
    workspaceCaptureCommand(value) &&
    isWorkspaceCapturePost(value) &&
    value.command.input?.action === 'accept'
  );
}

/**
 * Any posted frame for this database except a physical forecast, read at the frame or its
 * `command`. This keeps the original no-extra-post scope: every non-forecast command counts.
 */
function isNonForecastPost(value: unknown, database: string): boolean {
  if (value === null || typeof value !== 'object') return false;
  const frame = value as {
    database?: unknown;
    operation?: unknown;
    command?: { database?: unknown; operation?: unknown } | null;
  };
  const command = frame.command !== null && typeof frame.command === 'object' ? frame.command : {};
  if (frame.database !== database && command.database !== database) return false;
  return frame.operation !== 'physical-forecast' && command.operation !== 'physical-forecast';
}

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
  const queued = await store.createTurn(
    db.workspaceId,
    pkg.scope.threadId,
    'Capture original work',
    pkg.scope.triggerActor,
    null,
    {
      turnId: pkg.scope.turnId,
      agentId: pkg.agent.agentId,
      status: 'pending',
      executorKind: 'worker',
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
    physicalEpoch: 'hepoch_019af584-0000-7abc-8123-456789abcdef',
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
    launchId: pkg.scope.launchId,
    inputRef: pkg.snapshotId,
    bindingRef: 'capture-owner-binding',
    sessionCompatibilityKey: 'fixture',
    now: () => new Date().toISOString(),
  });
  await openNativeWorkspace(db);
  const policy = { schemaVersion: 1, statements: [] };
  const workspaceConfigRoot = join(root, 'workspaces', db.workspaceId, 'config');
  mkdirSync(workspaceConfigRoot, { recursive: true });
  writeFileSync(
    join(workspaceConfigRoot, 'workspace.jsonc'),
    JSON.stringify({
      schemaVersion: 1,
      workspace: {
        name: store.getWorkspace(db.workspaceId).name,
        policy: { mediation: policy },
      },
    })
  );
  await createRuntimeConfigManager({ dataRoot: root }).bindNativePolicyPublication(coreDb);
  const owner = currentAdmittedTestNanoHostOwner(coreDb)!;
  // Admitted attachment writes obtain the ordered contributor prefix and audience proof from the
  // real NanoHost audience snapshot before posting the Worker write.
  const authorizeContributors: Parameters<
    typeof createAndReserveWorkerStorageAttachment
  >[1]['authorizeContributors'] = async (contributors) => {
    const result = await owner.readSnapshot('nanohost.core-workspace-storage-audience', [
      db.workspaceId,
      {
        workspaceId: db.workspaceId,
        threadId: pkg.scope.threadId,
        turnId: pkg.scope.turnId,
        triggerActor: pkg.scope.triggerActor,
        launchId: pkg.scope.launchId,
        packageSnapshotId: pkg.snapshotId,
        agentId: pkg.agent.agentId,
      },
      policy,
      contributors.map(({ workspaceId, threadId, contributorRef }) => ({
        workspaceId,
        threadId,
        contributorRef,
      })),
    ]);
    if (result.state !== 'ready') throw new Error(`NanoHost audience read: ${result.reason}`);
    return result.value;
  };
  const binding = await createAndReserveWorkerStorageAttachment(
    coreDb,
    {
      ...testVolumeAllocation(
        readyTarget.physicalEpoch,
        timestamp,
        'capture-owner-binding',
        testEntityId('sbxi', 'capture-owner')
      ),
      deploymentId: target.deploymentId,
      runtimeTargetId: target.targetId,
      launchId: pkg.scope.launchId,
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
      authorizeContributors,
    },
    {
      attemptId: attempt.attemptId,
      target: readyTarget,
      readSnapshot: owner.readSnapshot,
      write: owner.writeStorageAttachment,
      expectedAttempt: { expectedAttemptBackendId: 'nanohost' },
    }
  );
  const workSlot = (pkg.extensions.openkit as { workerStorage: { workSlotRef: string } })
    .workerStorage.workSlotRef;
  expect(binding.currentWorkSlotRef).toBe(workSlot);
  admitTestWorkerTurn(store, queued, pkg.scope.launchId, {
    attemptId: attempt.attemptId,
    environmentPackageSnapshotId: pkg.snapshotId,
    retainedStorage: {
      storageRef: binding.storageRef,
      workSlotRef: workSlot,
      attachmentGeneration: binding.attachmentGeneration,
    },
  });
  const packageHash = createHash('sha256').update(pkg.snapshotId).digest('hex');
  const backendSessionId = nanoHostBackendSessionId(
    testEntityId('sbxi', 'capture-owner'),
    pkg.snapshotId
  );
  const anchor = await recordWorkerBackendSessionMaterializing(coreDb, {
    backendVersion: null,
    backendLineage: { kind: 'reference', imageRef: 'worker:test' },
    identity: {
      launchId: pkg.scope.launchId,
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
    launchId: pkg.scope.launchId,
    packageSnapshotId: pkg.snapshotId,
    storageRef: binding.storageRef,
    scopeDigest: binding.scopeDigest,
    workSlot,
    attachmentGeneration: binding.attachmentGeneration,
    sandboxId: nanoHostSandboxIdFromBackendSessionId(anchor.backendSessionId),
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
  return { root, coreDb, db, store, pkg, anchor, identity, bytes, source };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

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

it('rolls back the complete recovery index on late native refusal while retaining original raw evidence', async () => {
  const f = await fixture();
  await shutdownControlStoreWorkerClient();
  f.db.sqlite.exec(`CREATE TRIGGER reject_capture_recovery BEFORE INSERT ON workspace_reconciliation_records
    BEGIN SELECT RAISE(ABORT, 'capture recovery publication fault'); END`);
  const before = rows(f.db);
  const raw = rawBytes(f);
  await reopenAdmittedTestNanoHost(f.coreDb);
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
    expect(posted.mock.calls.filter(([request]) => isWorkspaceCaptureAccept(request))).toHaveLength(
      1
    );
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
  await reopenAdmittedTestNanoHost(f.coreDb);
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
  // Record the original OPEN too: fixture() already opens the native Workspace, and a reattach
  // OPEN must match that original opening.
  const posted = vi.spyOn(Worker.prototype, 'postMessage');
  const f = await fixture();
  const raw = rawBytes(f);
  await openNative(f);
  const afterOpen = posted.mock.calls.length;
  const database = `workspace:${
    nativeProductScope(f.root, {
      kind: 'workspace',
      workspaceId: f.db.workspaceId,
    }).path
  }`;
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
      index >= afterOpen && isNonForecastPost(request, database)
        ? [posted.mock.contexts[index]]
        : []
    );
    expect(
      posted.mock.calls.filter(([request]) => isWorkspaceCapturePost(request, database)).length
    ).toBeGreaterThan(0);
    expect(capturePosts.length).toBeGreaterThan(0);
    expect(new Set(capturePosts).size).toBe(1);
    const failedHost = capturePosts[0] as Worker;
    const since = posted.mock.calls.length;
    await failedHost.terminate();
    const failure = await held.result.catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'unavailable', commit: 'unknown' });
    expect(failure).not.toBeInstanceOf(PreservedWorkspaceCaptureRefusal);
    // After the lost FULL ACK only a reattach OPEN of this file may follow (Codex 23:43Z): it
    // matches the original opening, and the exact count is the original non-forecast posts plus
    // one OPEN per reattached file. No read, mutation or capture replay reaches a Worker.
    const frames = posted.mock.calls.map(([request]) => request as unknown);
    const lateFrames = frames
      .slice(since)
      .filter((request) => isNonForecastPost(request, database));
    expectOnlyReattachAndReads([...frames.slice(0, since), ...lateFrames], since);
    const reattached = lateFrames.filter(
      (request) => controlWorkerRequest(request)?.operation === 'open'
    );
    expect(reattached).toHaveLength(lateFrames.length);
    expect(reattached.length).toBeLessThanOrEqual(1);
    expect(
      frames.slice(afterOpen).filter((request) => isNonForecastPost(request, database))
    ).toHaveLength(capturePosts.length + reattached.length);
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

/** Runs the complete last capture gate: exact receipts and continuations, then raw sources. */
async function lastGate(f: Fixture, boundary: 'turn-end' | 'release' | 'successor') {
  await verifyWorkspaceCaptureSourcesAtGate(
    f.root,
    verifyWorkspaceCaptureAtGateInDb(f.db, f.anchor, boundary)
  );
}

it('refuses changed capture bytes at the destructive gate and on recovery readback', async () => {
  const f = await fixture();
  await openNative(f);
  await acceptWorkspaceCapture(f.db, f.identity, f.source.result, f.source.candidate, f.source);
  await expect(lastGate(f, 'turn-end')).resolves.toBeUndefined();

  // The original source is still present, so a changed byte must refuse at the last gate itself.
  const rawCandidatePath = join(
    f.root,
    'workspaces',
    f.identity.workspaceId,
    'evidence',
    'backend',
    'workspace-capture',
    f.identity.collectionId,
    'complete'
  );
  const originalRaw = readFileSync(rawCandidatePath);
  const mutated = Buffer.from(originalRaw);
  mutated[0] = mutated[0]! ^ 0xff;
  writeFileSync(rawCandidatePath, mutated);
  await expect(lastGate(f, 'turn-end')).rejects.toThrow(
    'Workspace capture source candidate digest conflicts.'
  );
  await expect(hasPendingWorkspaceCapture(f.coreDb, f.db, f.anchor)).rejects.toThrow(
    'Workspace capture source candidate digest conflicts.'
  );
  writeFileSync(rawCandidatePath, originalRaw);

  // Tampering committed candidate bytes in SQLite must fail closed at the destructive gate.
  f.db.sqlite.pragma('query_only = OFF');
  f.db.sqlite
    .prepare(
      'UPDATE workspace_snapshot_collections SET candidate = ? WHERE workspace_id = ? AND collection_id = ?'
    )
    .run(mutated, f.identity.workspaceId, f.identity.collectionId);
  f.db.sqlite.pragma('query_only = ON');
  await expect(lastGate(f, 'turn-end')).rejects.toThrow(
    'Workspace collection committed candidate identity is invalid.'
  );
});

it('refuses at the last gate a committed receipt that the exact receipt reader refuses', async () => {
  const f = await fixture();
  await openNative(f);
  await acceptWorkspaceCapture(f.db, f.identity, f.source.result, f.source.candidate, f.source);
  await expect(lastGate(f, 'turn-end')).resolves.toBeUndefined();
  const { result_json: resultJson } = f.db.sqlite
    .prepare(
      'SELECT result_json FROM workspace_snapshot_collections WHERE workspace_id = ? AND collection_id = ?'
    )
    .get(f.identity.workspaceId, f.identity.collectionId) as { result_json: string };
  const { head: _head, ...withoutHead } = JSON.parse(resultJson) as Record<string, unknown>;
  f.db.sqlite.pragma('query_only = OFF');
  f.db.sqlite
    .prepare(
      'UPDATE workspace_snapshot_collections SET result_json = ? WHERE workspace_id = ? AND collection_id = ?'
    )
    .run(JSON.stringify(withoutHead), f.identity.workspaceId, f.identity.collectionId);
  f.db.sqlite.pragma('query_only = ON');
  expect(() => readWorkspaceCollection(f.db, f.identity)).toThrow();
  await expect(lastGate(f, 'turn-end')).rejects.toThrow();
});

it('lets an abandon satisfy only its own capture boundary at the last gate', async () => {
  const f = await fixture();
  recordWorkspaceCaptureRecovery(f.db, f.anchor, f.identity, f.source);
  resolveWorkspaceReconciliationRecord({
    workspaceDb: f.db,
    workspaceId: f.identity.workspaceId,
    reconciliationRecordId: `wrr_capture_${f.identity.collectionId}`,
    decision: 'abandon',
    decidedAt: timestamp,
  });
  await expect(lastGate(f, 'turn-end')).resolves.toBeUndefined();
  await expect(lastGate(f, 'successor')).rejects.toThrow(
    'Workspace capture receipt is required before destructive work.'
  );
});
