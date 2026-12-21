// openkit-test-platform: posix

import { fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { type Worker as NativeWorker, Worker } from 'node:worker_threads';
import { WORKSPACE_RESOURCE_POLICY_FEATURE, WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import * as storageFiles from '@openkit/storage';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { acquireDataRootLock } from '../bootstrap/lock.js';
import { isScopeAdmitted, refuseScope, scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import {
  publishWorkspaceResourceCatalog,
  readWorkspaceResourceCatalog,
} from '../catalog/resource-catalog.js';
import { createCommunicationChannelServices } from '../channel-services.js';
import * as discordOwner from '../channels/discord-owner.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import {
  compactWorkspaceEvidenceBundles,
  recordWorkspaceEvidenceBundle,
} from '../evidence-bundles.js';
import { AutomationStore } from '../lib/automation-store.js';
import { FsStore } from '../lib/store.js';
import { cleanCancelledAdmissionTaskCheckpoints } from '../runtime/cancelled-admission-checkpoint-cleanup.js';
import { raiseRecordedPendingRequest } from '../runtime/pending-request-flow.js';
import { pendingRequestItemId } from '../runtime/pending-requests.js';
import { upsertWorkerCheckpoint } from '../runtime/worker-checkpoints.js';
import {
  cancelSchedulerAdmissionEntry,
  createSchedulerAdmissionEntry,
  denySchedulerAdmissionEntry,
} from '../scheduler-records.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { knowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import type { MembershipMainRequest } from '../test-support/membership-main-peer.js';
import {
  managedThreadPolicy,
  workspaceMembershipDecisionFixture,
} from '../test-support/resource-policy.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { createTestCoreDb, openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  acceptPlacementTestInvite,
  admitPlacementTestMember,
  createPlacementTestAccount,
  createPlacementTestInvite,
  readMembershipLocationRows,
  removePlacementTestMember,
} from '../test-support/workspace-membership-location.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import {
  beginWorkspaceDeletion,
  completeWorkspaceDeletion,
  getWorkspaceInvitation,
  getWorkspaceMember,
  getWorkspaceRegistryLifecycleFact,
  removeWorkspaceMember,
  revokeWorkspaceInvitation,
} from '../workspace-sharing.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { requireChannelStorage } from './communication-inbound.js';
import {
  communicationKernelFixture,
  openCommunicationFixture,
} from './communication-worker.test-support.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { formatCoreWriteReceiptKey } from './core-write-original-key.js';
import { isCoreWriteWireCommandEnvelope } from './core-write-ports.js';
import { inventoryRegularFiles, writeHotDataRootBackup } from './data-root-backup.js';
import {
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  readWorkspaceLifecycle,
  serverStoragePath,
} from './db.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import { isWorkspaceMutationGateClosed } from './server-owner-bindings.js';
import { serverWorkStorageDescriptor } from './server-work-schema.js';
import {
  createWorkspaceBackup,
  WORKSPACE_BACKUP_DATABASE_FORMATS,
  WORKSPACE_BACKUP_POLICY,
} from './workspace-backup.js';
import {
  parseWorkspaceBackupManifest,
  withVerifiedWorkspaceBackupBundle,
} from './workspace-backup-bundle.js';
import { abandonCapture, protectCapture } from './workspace-capture-protection.js';
import { nativeProductScope, readNativeTurnHistory } from './workspace-file-records.js';
import {
  archiveWorkspace,
  deleteWorkspaceGeneration,
  readWorkspaceLifecycleReceipt,
  readWorkspaceRestoreInventory,
  reconcileWorkspaceLifecycles,
  unarchiveWorkspace,
} from './workspace-lifecycle.js';
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import { readRecoveryExecution } from './workspace-recovery-journal.js';
import {
  moveInRequestHash,
  moveInWorkspaceBackup,
  readSignedMoveW1Receipt,
  restoreRequestHash,
} from './workspace-restore.js';
import { restoreInventoryCommand, restoreStagePath } from './workspace-restore-inventory.js';

const restoreCommitInterception = vi.hoisted(() => ({
  selected: undefined as
    | {
        corePath: string;
        requestId: string;
        workspaceId: string;
        gate: SharedArrayBuffer;
      }
    | undefined,
  worker: undefined as NativeWorker | undefined,
  replied: false,
}));

// As in the native client tests, the real entry and real SQL remain in use.
// Only the selected real host's covering COMMIT can withhold its actual reply.
vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const selected = restoreCommitInterception.selected;
        if (!selected) {
          super(filename, options);
          return;
        }
        const prelude = `
          const { workerData } = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const execute = Database.prototype.exec;
          const gate = workerData.gate;
          Database.prototype.exec = function(sql) {
            const result = execute.call(this, sql);
            if (/^COMMIT$/i.test(sql) && this.name === workerData.corePath && Atomics.load(gate, 2)) {
              const receipt = this.prepare('SELECT response_json FROM idempotency_requests WHERE request_key = ? AND response_kind = ?').get(JSON.stringify(['workspace.backup-restore', workerData.workspaceId, workerData.requestId]), 'storage-receipt');
              if (receipt && Atomics.load(gate, 0) === 0) {
                Atomics.store(gate, 3, this.pragma('synchronous', { simple: true }));
                if (this.inTransaction) throw new Error('W1 COMMIT is still active.');
                // Publish readiness only after the observer's metadata is complete.
                Atomics.store(gate, 0, 1);
                Atomics.wait(gate, 1, 0);
              }
            }
            return result;
          };
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        const require = createRequire(import.meta.url);
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: {
            ...options?.workerData,
            ...selected,
            gate: new Int32Array(selected.gate),
            databaseModule: require.resolve('better-sqlite3'),
          },
        });
        const post = this.postMessage.bind(this);
        const expectedRestoreKey = JSON.stringify([
          'workspace.backup-restore',
          selected.workspaceId,
          selected.requestId,
        ]);
        this.postMessage = (message, ...args) => {
          if (
            isCoreWriteWireCommandEnvelope(message) &&
            message.operation === 'write' &&
            (message.command as { database?: string }).database === `core:${selected.corePath}` &&
            message.originalKey.kind === 'receipt' &&
            message.originalKey.scope === selected.workspaceId &&
            message.originalKey.key === expectedRestoreKey
          ) {
            if (restoreCommitInterception.worker) throw new Error('Duplicate selected W1 post.');
            restoreCommitInterception.worker = this;
            Atomics.store(new Int32Array(selected.gate), 2, 1);
            this.on('message', (reply) => {
              if (reply.id === message.id) restoreCommitInterception.replied = true;
            });
          }
          return post(message, ...args);
        };
      }
    },
  };
});

const workspaceId = DEMO_WORKSPACE_ID;
const release = { releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) };
const roots: string[] = [];
// Coordinator's release-policy addendum extends the callable stub without changing the binary grammar.
const runCli: (
  argv: readonly string[],
  write?: (line: string) => void,
  deps?: { releaseIdentityPath?: string }
) => Promise<WorkspaceRecoveryCliReport> = runWorkspaceRecoveryCli;

afterEach(async () => {
  restoreCommitInterception.selected = undefined;
  restoreCommitInterception.worker = undefined;
  restoreCommitInterception.replied = false;
  await shutdownControlStoreWorkerClient();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Hashes fixture-owned bytes independently of the bundle parser. */
function sha(bytes: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Reads retained rows without creating or migrating an absent authority. */
function rows(path: string, table: string): unknown[] {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (
      (table === 'workspace_members' || table === 'workspace_invitations') &&
      !db.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', table)
    ) {
      return [];
    }
    return db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
  } finally {
    db.close();
  }
}

/** Copies a stopped owner's actual files, preserving required modes and omitting empty directories. */
function copyInventory(source: string, target: string, sourceDatabase: string, relative = '') {
  const result: { path: string; bytes: number; sha256: string; mode: number }[] = [];
  for (const name of readdirSync(join(source, relative)).sort()) {
    const path = relative ? `${relative}/${name}` : name;
    if (/^(indexes|logs|projections)(\/|$)/.test(path)) continue;
    const from = join(source, path);
    const stat = statSync(from);
    if (stat.isDirectory()) result.push(...copyInventory(source, target, sourceDatabase, path));
    else {
      expect(stat.isFile()).toBe(true);
      const entryPath = from === sourceDatabase ? 'db/workspace.sqlite' : path;
      const to = join(target, entryPath);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copyFileSync(from, to);
      chmodSync(to, stat.mode & 0o777);
      const bytes = readFileSync(to);
      result.push({
        path: entryPath,
        bytes: bytes.length,
        sha256: sha(bytes),
        mode: stat.mode & 0o777,
      });
    }
  }
  return result;
}

/** Makes a sealed input through existing native and hot-backup owners, independently of D0 capture. */
async function fixture(
  channelHistory = false,
  unfinished = false,
  longPage = false,
  beforeCapture?: (core: ReturnType<typeof openCoreDb>, ownerId: string) => void | Promise<void>
) {
  const root = mkdtempSync(join(tmpdir(), 'd0-restore-'));
  roots.push(root);
  const dataRoot = join(root, 'source');
  const store = await createDemoStore({
    dataRoot,
    ...(longPage
      ? {
          knowledge: [
            knowledgePageFixture(
              {
                id: `${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(60)}/${'d'.repeat(50)}`,
                title: 'Long retained page',
                content: 'Portable long page.',
                createdAt: '2026-10-21T10:00:00.000Z',
                updatedAt: '2026-10-21T10:00:00.000Z',
              },
              { kind: 'workspace', workspaceId }
            ),
          ],
        }
      : {}),
  });
  const core = openCoreDb(dataRoot);
  const ownerId = ensureLocalUser(core);
  recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: ownerId });
  const credential = createOpenKitAccessTokenRecord(core, {
    ownerUserId: ownerId,
    scope: 'workspace',
    workspaceIds: [workspaceId],
    expiresAt: '2999-01-01T00:00:00.000Z',
  });
  await expect(
    getControlStoreWorkerClient().provisionServerOwner(dataRoot, nanoHostStoreDescriptor)
  ).resolves.toEqual({ state: 'ready', owner: 'nanohost' });
  await beforeCapture?.(core, ownerId);
  core.sqlite.close();
  const db = openWorkspaceDb(dataRoot, workspaceId);
  try {
    recordWorkspaceEvidenceBundle(db, {
      id: 'evb_expiring',
      workspaceId,
      threadId: null,
      goalId: null,
      turnId: null,
      launchId: null,
      backendType: null,
      sourceKind: 'diagnostic',
      summary: 'Old diagnostic',
      rawEvidenceRefs: [],
      redactedEvidenceRefs: [],
      contentDigests: [],
      retentionClass: 'ephemeral-diagnostic',
      sensitivityClass: 'restricted',
      importStatus: 'collected',
      requiredFeatures: [],
      createdAt: '2020-01-01T00:00:00.000Z',
    });
  } finally {
    db.sqlite.close();
  }
  let capturedTurnId: string | undefined;
  let capturedCallId: string | undefined;
  let capturedCaptureId: string | undefined;
  if (unfinished) {
    const turn = await store.createTurn(workspaceId, DEMO_THREAD_ID, 'Captured unfinished Turn', {
      kind: 'user',
      id: ownerId,
    });
    capturedTurnId = turn.id;
    expect(['completed', 'interrupted', 'cancelled', 'failed']).not.toContain(turn.status);
    const history = openWorkspaceDb(dataRoot, workspaceId);
    try {
      await openTestNativeWorkspace(history);
      capturedCallId = (
        await startCapabilityCall({
          authorityActor: { kind: 'user', id: ownerId },
          capabilityId: 'mcp.recovery.probe',
          family: 'mcp',
          operation: 'mcp.call-tool',
          redactionClass: 'metadata-only',
          workspaceDb: history,
          workspaceId,
        })
      ).id;
      capturedCaptureId = randomUUID();
      protectCapture(history, workspaceId, capturedCaptureId);
    } finally {
      history.sqlite.close();
    }
  }
  const pendingId = randomUUID();
  let channelTurnId: string | undefined;
  if (channelHistory) {
    const turn = await store.createTurn(workspaceId, DEMO_THREAD_ID, 'Historical channel request', {
      kind: 'user',
      id: ownerId,
    });
    channelTurnId = turn.id;
    const pendingDb = openWorkspaceDb(dataRoot, workspaceId);
    const now = new Date().toISOString();
    const itemId = pendingRequestItemId(pendingId, 'request');
    const questions = [
      {
        id: 'color',
        header: 'Color',
        question: 'Choose a color.',
        options: null,
        isOther: true,
        isSecret: false,
      },
    ];
    try {
      await raiseRecordedPendingRequest(
        store,
        pendingDb.sqlite,
        {
          requestId: pendingId,
          workspaceId,
          threadId: DEMO_THREAD_ID,
          raisingTurnId: turn.id,
          requestItemId: itemId,
          kind: 'user-input',
          requesterKind: 'person',
          responsibleUserId: ownerId,
          questions,
          questionDigest: 'd0-recovery-channel-question',
          now,
        },
        {
          id: itemId,
          owner: { kind: 'workspace', workspaceId },
          threadId: DEMO_THREAD_ID,
          turnId: turn.id,
          responsibleUserId: ownerId,
          type: 'user-input-request',
          status: 'completed',
          userInputRequestId: pendingId,
          prompt: 'Choose a color.',
          questions,
          createdAt: now,
          completedAt: now,
        }
      );
    } finally {
      pendingDb.sqlite.close();
    }
  }
  const channelQuery = {
    actor: { kind: 'session' as const, userId: ownerId },
    workspaceId,
    threadId: DEMO_THREAD_ID,
    pendingRequestId: pendingId,
  };
  // Exercise the actual channel admission owner without contacting an external transport.
  const inspectChannel = async () => {
    const channelDb = openCoreDb(dataRoot);
    const observeOwner = vi.spyOn(discordOwner, 'openCommunicationDiscordChannel');
    try {
      const kernel = communicationKernelFixture(
        channelDb,
        () => null,
        () => {
          throw new Error('A Workspace inspection cannot write a Core receipt.');
        }
      );
      const binding = await openCommunicationFixture(channelDb, 'server', kernel);
      requireChannelStorage(
        createCommunicationChannelServices({
          coreDb: channelDb,
          store,
          mode: 'server',
          openWorkspace: (id) => openWorkspaceDb(dataRoot, id),
          invokePending: async () => {
            throw new Error('An inspection must not dispatch a channel effect.');
          },
          discordOwners: binding.owners,
          discordConfig: { applicationId: '123456789012345678', publicKey: '0'.repeat(64) },
          publicBaseUrl: 'https://openkit.example.invalid',
        })
      );
      const [ownerOptions] = observeOwner.mock.calls[0] ?? [];
      if (!ownerOptions) throw new Error('The admitted Discord owner did not open.');
      return ownerOptions.inspectPending(channelQuery);
    } finally {
      observeOwner.mockRestore();
      channelDb.sqlite.close();
    }
  };
  if (channelHistory)
    expect(await inspectChannel()).toMatchObject({ status: 'available', responseAllowed: true });
  await shutdownControlStoreWorkerClient();
  const sourceDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
  const knowledgeBaseId = readDefaultKnowledgeBaseId({
    dataRoot,
    scope: { kind: 'workspace', workspaceId },
  });
  const parent = join(root, 'parent');
  await writeHotDataRootBackup({
    dataRoot,
    backupRoot: parent,
    backupId: allocateEntityId('drb'),
    sourceDeploymentId,
    startedAt: '2026-10-21T10:00:00.000Z',
    completedAt: '2026-10-21T10:00:00.000Z',
  });
  const bundleRoot = join(root, 'bundle');
  mkdirSync(bundleRoot, { mode: 0o700 });
  const inventory = copyInventory(
    join(parent, 'workspaces', workspaceId),
    bundleRoot,
    workspaceDbPath(parent, workspaceId)
  );
  const sourceDb = new Database(workspaceDbPath(dataRoot, workspaceId), {
    readonly: true,
    fileMustExist: true,
  });
  let capturedRevision: number;
  try {
    capturedRevision = sourceDb
      .prepare('SELECT revision FROM control_workspaces WHERE id=?')
      .pluck()
      .get(workspaceId) as number;
  } finally {
    sourceDb.close();
  }
  const manifest = parseWorkspaceBackupManifest({
    format: 'openkit-workspace-backup',
    version: 1,
    purpose: 'backup',
    backupId: allocateEntityId('wsbak'),
    workspaceId,
    sourceDeploymentId,
    knowledgeBaseIds: [knowledgeBaseId],
    capturedRevision,
    priorMoves: [],
    release: { version: release.releaseTag, buildId: release.sourceCommit },
    requiredFeatures: [],
    databaseFormats: [
      {
        path: 'db/workspace.sqlite',
        markers: { 'drizzle.workspace': WORKSPACE_BACKUP_DATABASE_FORMATS['drizzle.workspace']! },
      },
    ],
    capture: {
      startedAt: '2026-10-21T10:00:00.000Z',
      completedAt: '2026-10-21T10:00:00.000Z',
      consistency: 'quiescent',
    },
    inventory,
    inventoryDigest: sha(JSON.stringify(inventory)),
    coverage: {
      includedAuthorities: ['workspace-control', 'workspace-content', 'knowledge'],
      snapshotRoots: ['db', 'knowledge', 'evidence', 'config'],
      omittedProjections: ['indexes', 'logs', 'projections'],
      omittedVolumes: [],
      externalDependencies: [],
    },
    accounts: { ownerId, memberIds: [ownerId], privateAudienceRefs: [] },
  });
  const writeManifest = (value = manifest) => {
    const raw = JSON.stringify(value);
    writeFileSync(join(bundleRoot, 'manifest.json'), raw, { mode: 0o600 });
    writeFileSync(
      join(bundleRoot, 'seal.json'),
      JSON.stringify({
        format: 'openkit-workspace-backup-seal',
        version: 1,
        backupId: value.backupId,
        purpose: value.purpose,
        manifestDigest: sha(raw),
      }),
      { mode: 0o600 }
    );
  };
  writeManifest();
  const releaseIdentityPath = join(root, 'release-identity.json');
  writeFileSync(releaseIdentityPath, JSON.stringify(release), { mode: 0o600 });
  mkdirSync(join(root, 'staging'));
  await withVerifiedWorkspaceBackupBundle(
    {
      bundleRoot,
      stagingParent: join(root, 'staging'),
      admission: new FileStorageAdmission(root, () => 0n),
      expectedRelease: manifest.release,
      supportedDatabaseFormats: WORKSPACE_BACKUP_DATABASE_FORMATS,
    },
    async (verified) => {
      expect(verified.manifest).toEqual(manifest);
    }
  );
  const requestId = randomUUID();
  const argv = [
    'restore',
    '--data-root',
    dataRoot,
    '--bundle-root',
    bundleRoot,
    '--workspace-id',
    workspaceId,
    '--request-id',
    requestId,
  ];
  return {
    root,
    dataRoot,
    store,
    ownerId,
    credential,
    bundleRoot,
    manifest,
    writeManifest,
    releaseIdentityPath,
    requestId,
    argv,
    inspectChannel,
    channelTurnId,
    capturedTurnId,
    capturedCallId,
    capturedCaptureId,
  };
}

/** Refusal oracles name the exact product code and reject disclosure or a success report. */
async function refuses(f: Awaited<ReturnType<typeof fixture>>, code: string, argv = f.argv) {
  const output: string[] = [];
  const error: unknown = await runCli(argv, (line) => output.push(line), f).catch(
    (value: unknown) => value
  );
  expect(error).toBeInstanceOf(WorkspaceRecoveryError);
  expect((error as WorkspaceRecoveryError).code).toBe(code);
  expect(output).toEqual([]);
  expect(String(error)).not.toContain(f.root);
}

/** Closes the live predecessor before invoking the stopped W7 command. */
async function archiveRestorePredecessor(
  f: Awaited<ReturnType<typeof fixture>>,
  ownerId = f.ownerId
) {
  const coreDb = openCoreDb(f.dataRoot);
  try {
    await openAdmittedTestNanoHost(coreDb);
    const archived = await archiveWorkspace(
      { coreDb, workspaceId, store: f.store },
      { kind: 'user', userId: ownerId },
      false
    );
    expect(archived.state).toBe('archived');
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
  }
}

/** Installs a conflicting terminal registry fact through the original Core fixture owner. */
function retireLegacyRegistryFixture(core: ReturnType<typeof openCoreDb>, ownerId: string) {
  core.sqlite
    .transaction(() => {
      const current = readWorkspaceLifecycle(core.sqlite, workspaceId);
      if (current?.state === 'restoring') {
        // After W7 (Archived -> Restoring), model a competing W2 rollback before legacy retirement.
        core.sqlite
          .prepare(
            `UPDATE workspace_registry
             SET lifecycle_state = 'archived', revision = revision + 1
             WHERE workspace_id = ? AND lifecycle_state = 'restoring' AND revision = ?`
          )
          .run(workspaceId, current.revision);
      }
      const registry = getWorkspaceRegistryLifecycleFact(core, workspaceId)!;
      const deleting = beginWorkspaceDeletion({
        coreDb: core,
        workspaceId,
        originalOwnerUserId: ownerId,
        expectedRegistryRevision: registry.registryRevision,
      });
      completeWorkspaceDeletion({
        coreDb: core,
        workspaceId,
        originalOwnerUserId: ownerId,
        expectedRegistryRevision: deleting.registryRevision,
      });
    })
    .immediate();
  expect(getWorkspaceRegistryLifecycleFact(core, workspaceId)?.status).toBe('deleted');
}

/** Seals the existing quiescent snapshot fixture for MOVE, independent of the source finish route. */
async function freshMove() {
  const f = await fixture();
  f.writeManifest({ ...f.manifest, purpose: 'move' });
  const targetRoot = join(f.root, 'move-target');
  const target = createTestCoreDb(targetRoot);
  let targetOwnerId: string;
  try {
    targetOwnerId = ensureLocalUser(target);
    expect(readDataRootLayoutMarker(targetRoot).deploymentId).not.toBe(
      f.manifest.sourceDeploymentId
    );
    expect(readWorkspaceLifecycle(target.sqlite, workspaceId)).toBeUndefined();
  } finally {
    target.sqlite.close();
  }
  const input = {
    dataRoot: targetRoot,
    bundleRoot: f.bundleRoot,
    requestId: randomUUID(),
    targetOwnerId,
    memberMappings: [],
    expectedRelease: f.manifest.release,
    admission: new FileStorageAdmission(targetRoot, () => 0n),
  };
  return { f, input, targetRoot };
}

it('W1/W3 (lane-E 05): a failed MOVE never removes pre-existing target bytes', async () => {
  const { f, input, targetRoot } = await freshMove();
  const root = join(targetRoot, 'workspaces', workspaceId);
  const targetDb = join(root, 'db', `ws_${workspaceId}.gen_1.sqlite`);
  const marker = join(root, 'pre-existing-note.txt');
  mkdirSync(dirname(targetDb), { recursive: true });
  mkdirSync(join(targetRoot, 'server', 'backups'), { recursive: true });
  // Seed a valid prior DB with a thread absent from the incoming cut: it is not a replay.
  const priorThread = await f.store.createThread(workspaceId, 'Only in the target before MOVE');
  const reader = openWorkspaceReadDb(f.dataRoot, workspaceId);
  try {
    await reader.sqlite.backup(targetDb);
  } finally {
    reader.sqlite.close();
  }
  writeFileSync(marker, priorThread.id);
  const digest = (path: string) => (existsSync(path) ? sha(readFileSync(path)) : null);
  const prior = { db: digest(targetDb), marker: digest(marker) };
  // Reject the actual publish after staging. A valid bundle and pre-existing staging parent
  // must not turn this rollback witness into a successful import after the digest fix.
  const target = openCoreDb(targetRoot);
  try {
    target.sqlite.exec(`CREATE TRIGGER reject_move_w1 BEFORE UPDATE OF lifecycle_state ON workspace_registry
      WHEN OLD.lifecycle_state = 'restoring' AND NEW.lifecycle_state = 'active'
      BEGIN SELECT RAISE(ABORT, 'fixture refuses move publication'); END`);
  } finally {
    target.sqlite.close();
  }
  await expect(moveInWorkspaceBackup(input)).rejects.toThrow();
  expect({ db: digest(targetDb), marker: digest(marker) }).toEqual(prior);
});

it('W1/L0 (lane-E 03): fresh MOVE creates its staging parent and replays the original commit', async () => {
  const { input, targetRoot } = await freshMove();
  expect(existsSync(join(targetRoot, 'server', 'backups'))).toBe(false);
  const first = await moveInWorkspaceBackup(input);
  expect(first).toMatchObject({ workspaceId, disposition: 'imported', nextAction: 'none' });
  const target = openCoreDb(targetRoot);
  try {
    expect(readWorkspaceLifecycle(target.sqlite, workspaceId)).toMatchObject({
      state: 'active',
      generation: 1,
      revision: first.currentRevision,
    });
  } finally {
    target.sqlite.close();
  }
  const installed = openWorkspaceReadDb(targetRoot, workspaceId);
  try {
    expect(
      installed.sqlite
        .prepare('SELECT id FROM control_threads WHERE id = ?')
        .pluck()
        .get(DEMO_THREAD_ID)
    ).toBe(DEMO_THREAD_ID);
  } finally {
    installed.sqlite.close();
  }
  expect(await moveInWorkspaceBackup(input)).toEqual(first);
});

it.each(['overwrite W7', 'fresh MOVE'] as const)(
  'rr-workspace-move-restore ruling 7: %s owns its stage after commit reply loss',
  async (mode) => {
    const move = mode === 'fresh MOVE' ? await freshMove() : undefined;
    const f = move?.f ?? (await fixture());
    if (!move) await archiveRestorePredecessor(f);
    const dataRoot = move?.targetRoot ?? f.dataRoot;
    const requestId = move?.input.requestId ?? f.requestId;
    const client = getControlStoreWorkerClient();
    const write = client.write.bind(client);
    const register = client.privateWorkspace.bind(client);
    let commitObserved = false;
    const dropReply = () => {
      commitObserved = true;
      throw Object.assign(new Error('Fixture lost the inventory commit reply'), {
        commit: 'unknown',
      });
    };
    let w7Posting: unknown;
    const bindWrite = client.bindWorkspaceLifecycleWrite.bind(client);
    const bindSpy = move
      ? undefined
      : vi.spyOn(client, 'bindWorkspaceLifecycleWrite').mockImplementation((...args) => {
          const token = bindWrite(...args);
          const responseJson = args[6]?.insert?.responseJson;
          if (
            typeof responseJson === 'string' &&
            responseJson.includes(requestId) &&
            responseJson.includes('"stageIdentity"')
          )
            w7Posting = token;
          return token;
        });
    const restore = move
      ? vi.spyOn(client, 'privateWorkspace').mockImplementation(async (...args) => {
          const result = await register(...args);
          if (args[1].action === 'register-move' && args[1].inventory.requestId === requestId)
            dropReply();
          return result;
        })
      : vi.spyOn(client, 'write').mockImplementation(async (...args) => {
          const result = await write(...args);
          if (w7Posting !== undefined && args[2] === w7Posting) dropReply();
          return result;
        });
    try {
      await expect(
        move ? moveInWorkspaceBackup(move.input) : runCli(f.argv, () => {}, f)
      ).rejects.toThrow();
    } finally {
      restore.mockRestore();
      bindSpy?.mockRestore();
    }
    expect(commitObserved).toBe(true);
    await shutdownControlStoreWorkerClient();
    const cold = openCoreDb(dataRoot);
    try {
      const owner = { coreDb: cold, workspaceId };
      const read = () => readWorkspaceLifecycle(cold.sqlite, workspaceId);
      const predecessor = move ? null : 1;
      expect(read()).toMatchObject({ state: 'restoring', generation: predecessor });
      const inventory = readWorkspaceRestoreInventory(owner)!;
      expect(inventory).toMatchObject({
        requestId,
        predecessor,
        generation: (predecessor ?? 0) + 1,
      });
      expect(inventory.blobDigests).toContain(f.manifest.inventory[0]!.sha256);
      const stage = restoreStagePath(dataRoot, inventory);
      expect(existsSync(stage)).toBe(true);
      writeFileSync(join(stage, 'private-crash-fixture'), 'owned by the original stage');
      const sibling = join(dirname(stage), '.unrelated-stage');
      writeFileSync(sibling, 'not owned by this request');
      const store = new FsStore({ dataRoot });
      const time = vi.spyOn(Date, 'now').mockReturnValue(inventory.deadline + 1);
      try {
        await reconcileWorkspaceLifecycles(cold, store);
        const settled = read();
        expect(settled).toMatchObject({
          state: move ? 'deleted' : 'archived',
          generation: predecessor,
        });
        expect(readWorkspaceRestoreInventory(owner)).toBeUndefined();
        expect(existsSync(stage)).toBe(false);
        expect(readFileSync(sibling, 'utf8')).toBe('not owned by this request');
        await reconcileWorkspaceLifecycles(cold, store);
        expect(read()).toEqual(settled);
        expect(readFileSync(sibling, 'utf8')).toBe('not owned by this request');
      } finally {
        time.mockRestore();
      }
    } finally {
      cold.sqlite.close();
    }
  }
);

it('rr-workspace-move-restore ruling 5: offline W8 refuses a held root and a missing target W1', async () => {
  const f = await fixture();
  f.writeManifest({ ...f.manifest, purpose: 'move' });
  await archiveRestorePredecessor(f);
  const argv = [
    'finish',
    '--data-root',
    f.dataRoot,
    '--workspace-id',
    workspaceId,
    '--backup-id',
    f.manifest.backupId,
  ];
  const core = openCoreDb(f.dataRoot);
  try {
    const read = () => readWorkspaceLifecycle(core.sqlite, workspaceId);
    const archived = read();
    expect(archived?.state).toBe('archived');
    const output: string[] = [];
    const finish = () => runCli(argv, (line) => output.push(line), f);
    const lock = acquireDataRootLock(f.dataRoot, { bootId: randomUUID() });
    try {
      await expect.soft(finish()).rejects.toMatchObject({ code: 'root-locked' });
      expect(read()).toEqual(archived);
    } finally {
      lock.release();
    }
    // A valid source snapshot does not supply the target owner's W1 acknowledgement.
    await expect.soft(finish()).rejects.toMatchObject({ code: 'recovery-required' });
    expect(read()).toEqual(archived);
    expect(output).toEqual([]);
  } finally {
    core.sqlite.close();
  }
});

it('retires an Archived MOVE only after signed target W1, then replays W8', async () => {
  const { f, input, targetRoot } = await freshMove();
  await archiveRestorePredecessor(f);
  const bundleRoot = join(f.root, 'offline-move');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const secretPath = join(f.root, 'target-private.pem');
  const keyPath = join(f.root, 'target-public.pem');
  const receiptPath = join(f.root, 'target-receipt.json');
  writeFileSync(secretPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
  writeFileSync(keyPath, publicKey.export({ format: 'pem', type: 'spki' }));
  const backupId = allocateEntityId('wsbak');
  const capture = await runCli(
    [
      'capture',
      '--source-data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--expected-source-deployment-id',
      f.manifest.sourceDeploymentId,
      '--bundle-root',
      bundleRoot,
      '--backup-id',
      backupId,
      '--purpose',
      'move',
    ],
    () => {},
    f
  );
  expect(capture.disposition).toBe('prepared');
  const finish = [
    'finish',
    '--data-root',
    f.dataRoot,
    '--workspace-id',
    workspaceId,
    '--backup-id',
    backupId,
  ];
  expect(
    (
      await runCli(
        [
          ...finish,
          '--target-deployment-id',
          readDataRootLayoutMarker(targetRoot).deploymentId,
          '--target-request-id',
          input.requestId,
          '--target-public-key',
          keyPath,
        ],
        () => {},
        f
      )
    ).disposition
  ).toBe('sealed');
  const target = await runCli(
    [
      'move-in',
      '--data-root',
      targetRoot,
      '--bundle-root',
      bundleRoot,
      '--request-id',
      input.requestId,
      '--target-owner-id',
      input.targetOwnerId,
      '--receipt-signing-key',
      secretPath,
    ],
    () => {},
    f
  );
  expect(target.disposition).toBe('imported');
  const receipt = target.targetW1Receipt!;
  const retire = () => runCli([...finish, '--target-w1-receipt', receiptPath], () => {}, f);
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, requestId: randomUUID() }));
  await expect(retire()).rejects.toMatchObject({ code: 'safety-unproved' });
  writeFileSync(receiptPath, JSON.stringify(receipt));
  const result = await retire();
  expect(result.disposition).toBe('moved-out');
  const source = openCoreDb(f.dataRoot);
  try {
    expect(readWorkspaceLifecycle(source.sqlite, workspaceId)).toMatchObject({
      state: 'deleted',
      revision: result.currentRevision,
    });
  } finally {
    source.sqlite.close();
  }
  expect(await retire()).toEqual(result);
});

it('P04/W7→W1: restore does not revive removed memberships or revoked and expired invitations', async () => {
  type Invite = ReturnType<typeof createPlacementTestInvite>;
  let former!: Invite;
  let revoked!: Invite;
  let expired!: Invite;
  const f = await fixture(false, false, false, (core, ownerId) => {
    former = createPlacementTestInvite(
      core,
      workspaceId,
      ownerId,
      createPlacementTestAccount(core).email
    );
    revoked = createPlacementTestInvite(
      core,
      workspaceId,
      ownerId,
      createPlacementTestAccount(core).email
    );
    expired = createPlacementTestInvite(
      core,
      workspaceId,
      ownerId,
      createPlacementTestAccount(core).email,
      new Date('2000-01-01T00:00:00.000Z')
    );
    expect(acceptPlacementTestInvite(core, former)).toMatchObject({
      kind: 'accepted',
      member: { revision: 1 },
    });
  });
  const core = openCoreDb(f.dataRoot);
  try {
    const authorization = workspaceMembershipDecisionFixture(core, f.ownerId, workspaceId);
    const member = (id: string) => getWorkspaceMember(core, workspaceId, id);
    expect(member(former.inviteeUserId)).toMatchObject({ status: 'active', revision: 1 });
    expect(
      core.sqlite
        .transaction(() =>
          removeWorkspaceMember({
            coreDb: core,
            workspaceId,
            authorization,
            actorUserId: f.ownerId,
            memberUserId: former.inviteeUserId,
            expectedRevision: 1,
          })
        )
        .immediate()
    ).toMatchObject({ kind: 'removed', member: { revision: 2, status: 'removed' } });
    expect(
      core.sqlite
        .transaction(() =>
          revokeWorkspaceInvitation({
            coreDb: core,
            workspaceId,
            authorization,
            actorUserId: f.ownerId,
            invitationId: revoked.invitationId,
            expectedRevision: revoked.revision,
          })
        )
        .immediate()
    ).toMatchObject({ kind: 'revoked' });
    const tombstone = member(former.inviteeUserId);
    expect(tombstone).toMatchObject({ status: 'removed', revision: 2 });
    const revokedBeforeW1 = getWorkspaceInvitation(core, revoked.invitationId);
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    const generation = readWorkspaceLifecycle(core.sqlite, workspaceId)!.generation!;
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'restored' });
    const selected = workspaceDbPath(f.dataRoot, workspaceId);
    expect(selected).not.toBe(predecessor);
    expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({
      state: 'active',
      generation: generation + 1,
    });
    // W1 may have reaped gen1. Read the original terminal facts through the newly selected owner.
    expect(member(former.inviteeUserId)).toEqual(tombstone);
    expect(getWorkspaceInvitation(core, revoked.invitationId)).toEqual(revokedBeforeW1);
    for (const [old, status, revision] of [
      [revoked, 'revoked', revoked.revision + 1],
      [expired, 'expired', expired.revision],
    ] as const) {
      expect(getWorkspaceInvitation(core, old.invitationId)).toMatchObject({
        effectiveStatus: status,
        revision,
        expiresAt: old.expiresAt,
      });
      expect(acceptPlacementTestInvite(core, old, revision)).toMatchObject({
        kind: 'invitation_not_pending',
      });
      expect(member(old.inviteeUserId)).toBeNull();
    }

    const captured = join(f.bundleRoot, 'db/workspace.sqlite');
    expect(readMembershipLocationRows(captured, 'workspace_members')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: former.inviteeUserId, status: 'active', revision: 1 }),
      ])
    );
    expect(readMembershipLocationRows(captured, 'workspace_invitations')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ invitation_id: revoked.invitationId, status: 'pending' }),
        expect.objectContaining({
          invitation_id: expired.invitationId,
          status: 'pending',
          expires_at: expired.expiresAt,
        }),
      ])
    );
    expect(readMembershipLocationRows(selected, 'workspace_members')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          user_id: former.inviteeUserId,
          invitation_id: former.invitationId,
          status: 'removed',
          revision: 2,
        }),
      ])
    );
  } finally {
    core.sqlite.close();
  }
}, 120_000);

it('P04/W1: a warmed membership read follows the selected generation after restore', async () => {
  const f = await fixture();
  const core = openCoreDb(f.dataRoot);
  try {
    const fresh = createPlacementTestAccount(core);
    const member = (id: string) => getWorkspaceMember(core, workspaceId, id);
    expect(member(f.ownerId)).toMatchObject({ status: 'active', isOwner: true });
    expect(member(fresh.userId)).toBeNull();
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    const generation = readWorkspaceLifecycle(core.sqlite, workspaceId)!.generation!;
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'restored' });
    const selected = workspaceDbPath(f.dataRoot, workspaceId);
    expect(selected).not.toBe(predecessor);
    expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({
      state: 'active',
      generation: generation + 1,
    });
    // Distinguish the warmed old answer from a new member who can exist only after W1.
    expect(member(fresh.userId)).toBeNull();
    const afterSwitch = createPlacementTestInvite(core, workspaceId, f.ownerId, fresh.email);
    const accepted = acceptPlacementTestInvite(core, afterSwitch);
    expect(accepted).toMatchObject({ kind: 'accepted', member: { status: 'active', revision: 1 } });
    if (accepted.kind !== 'accepted')
      throw new Error('Selected generation did not admit the member.');
    expect(member(fresh.userId)).toEqual(accepted.member);
    expect(readMembershipLocationRows(selected, 'workspace_members')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          user_id: fresh.userId,
          status: 'active',
          invitation_id: afterSwitch.invitationId,
        }),
      ])
    );
    expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({
      state: 'active',
      generation: generation + 1,
    });
  } finally {
    core.sqlite.close();
  }
}, 120_000);

it('P04/C2: a separate production Main reads current membership, fails closed, and follows W1', async () => {
  const f = await fixture();
  const core = openCoreDb(f.dataRoot);
  onTestFinished(() => {
    core.sqlite.close();
  });
  const peer = fork(
    fileURLToPath(new URL('../test-support/membership-main-peer.ts', import.meta.url)),
    [f.dataRoot],
    { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
  );
  const exited = once(peer, 'exit');
  onTestFinished(async () => {
    if (peer.exitCode === null && peer.signalCode === null) peer.kill('SIGKILL');
    await exited;
  });
  const request = async (command: MembershipMainRequest) => {
    const pending = once(peer, 'message', { signal: AbortSignal.timeout(30_000) });
    peer.send(command);
    const [reply] = await Promise.race([
      pending,
      exited.then((exit) => {
        throw new Error(`Membership Main exited: ${JSON.stringify(exit)}`);
      }),
    ]);
    if (reply.error) throw new Error(reply.error);
    return reply.result as unknown;
  };
  const read = (userId: string, failRecheck?: true) =>
    request({ kind: 'read', workspaceId, userId, ...(failRecheck ? { failRecheck } : {}) });
  const accept = (email: string) =>
    expect(
      acceptPlacementTestInvite(
        core,
        createPlacementTestInvite(core, workspaceId, f.ownerId, email)
      )
    ).toMatchObject({ kind: 'accepted' });
  const initial = createPlacementTestAccount(core);
  const changed = createPlacementTestAccount(core);
  accept(initial.email);
  const generation = readWorkspaceLifecycle(core.sqlite, workspaceId)!.generation!;
  const onGeneration = (selected: number, role: 'member' | null) => ({
    registered: false,
    requests: 1,
    generations: [selected],
    role,
    outsideRole: null,
    injected: false,
  });
  expect(await read(initial.userId)).toEqual(onGeneration(generation, 'member'));
  expect(await read(changed.userId)).toEqual(onGeneration(generation, null));
  accept(changed.email);
  expect(readWorkspaceLifecycle(core.sqlite, workspaceId)?.generation).toBe(generation);
  expect(await read(changed.userId)).toEqual(onGeneration(generation, 'member'));
  expect.soft(await read(changed.userId, true)).toEqual({
    registered: false,
    requests: 2,
    generations: [generation],
    priorRole: 'member',
    injected: true,
    rechecked: null,
    role: null,
    outsideRole: null,
  });

  // The CLI requires a stopped root. Drop the peer's Storage Worker, not its Main process.
  expect(await request({ kind: 'stop-worker' })).toEqual({ stopped: true });
  await archiveRestorePredecessor(f);
  await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'restored' });
  expect(readWorkspaceLifecycle(core.sqlite, workspaceId)).toMatchObject({
    state: 'active',
    generation: generation + 1,
  });
  expect(await read(changed.userId)).toEqual(onGeneration(generation + 1, 'member'));
  const authorization = workspaceMembershipDecisionFixture(core, f.ownerId, workspaceId);
  expect(
    core.sqlite
      .transaction(() =>
        removeWorkspaceMember({
          coreDb: core,
          workspaceId,
          authorization,
          actorUserId: f.ownerId,
          memberUserId: changed.userId,
          expectedRevision: 1,
        })
      )
      .immediate()
  ).toMatchObject({ kind: 'removed' });
  expect(await read(changed.userId)).toEqual(onGeneration(generation + 1, null));
  expect(await read(initial.userId)).toEqual(onGeneration(generation + 1, 'member'));
  expect(await request({ kind: 'stop-worker' })).toEqual({ stopped: true });
}, 165_000);

async function expectArchiveFirst(f: Awaited<ReturnType<typeof fixture>>, argv: string[]) {
  const attempt = runCli(argv, () => {}, f);
  await expect(attempt).rejects.toMatchObject({ code: 'recovery-required' });
  // Keep the operator guidance failure visible while exercising the subsequent archived path.
  await expect
    .soft(attempt)
    .rejects.toMatchObject({ message: expect.stringContaining('workspace.archive') });
}

describe('D0-2 same-deployment restore', () => {
  it('restores long Knowledge paths through the existing Notebook and backup readers', async () => {
    const f = await fixture(false, false, true);
    const path = `${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(60)}/${'d'.repeat(50)}.md`;
    const original = readTestWorkspaceNotebookSelection(f.dataRoot, workspaceId);
    const content = original.notebook.readRevision(original.head.notebookCommit).files[path];
    expect(content).toContain('Portable long page.');
    await expectArchiveFirst(f, f.argv);
    await archiveRestorePredecessor(f);
    const result = await runCli(f.argv, () => {}, f);
    expect(result.disposition).toBe('restored');
    const restored = readTestWorkspaceNotebookSelection(f.dataRoot, workspaceId);
    expect(restored.notebook.readRevision(restored.head.notebookCommit).files[path]).toBe(content);
  });

  it('uses server.fileReserveBytes for stopped restore before publishing any replacement', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    mkdirSync(join(f.dataRoot, 'config'), { recursive: true });
    writeFileSync(
      join(f.dataRoot, 'config/server.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        server: { fileReserveBytes: 2_000_000_000 },
      })
    );
    const fs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
    const original = fs.statfsSync;
    const capacity = vi.spyOn(fs, 'statfsSync').mockImplementation((path, options) => {
      const actual = original(path, options as { bigint: true });
      return { ...actual, bavail: 1_500_000_000n, bsize: 1n };
    });
    syncBuiltinESMExports();
    const before = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
    try {
      await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
        code: 'capacity-exceeded',
      });
      expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(before);
      const core = openCoreDb(f.dataRoot);
      try {
        expect(readRecoveryExecution(core, f.requestId)).toBeUndefined();
      } finally {
        core.sqlite.close();
      }
    } finally {
      capacity.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('retains the actual W1 commit after its native host loses the FULL reply, then replays without replacement', async () => {
    const f = await fixture();
    await expectArchiveFirst(f, f.argv);
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    const predecessorBytes = readFileSync(predecessor);
    const gate = new Int32Array(new SharedArrayBuffer(16));
    restoreCommitInterception.selected = {
      corePath: coreDbPath(f.dataRoot),
      requestId: f.requestId,
      workspaceId,
      gate: gate.buffer as SharedArrayBuffer,
    };
    const client = getControlStoreWorkerClient();
    const write = client.write.bind(client);
    let nativeFailure: unknown;
    const expectedW1Key = JSON.stringify(['workspace.backup-restore', workspaceId, f.requestId]);
    const writer = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
      try {
        return await write(...args);
      } catch (error) {
        if (
          args[3]?.originalKey?.kind === 'receipt' &&
          args[3].originalKey.scope === workspaceId &&
          args[3].originalKey.key === expectedW1Key
        )
          nativeFailure = error;
        throw error;
      }
    });
    const tuple = () =>
      Object.fromEntries(
        [
          'workspace_registry',
          'workspace_members',
          'scheduler_admission_entries',
          'scheduler_execution_attempts',
          'audit_events',
          'idempotency_requests',
        ].map((table) => [table, rows(coreDbPath(f.dataRoot), table)])
      );
    let settled = false;
    let command: Promise<unknown> | undefined;
    try {
      command = runCli(f.argv, () => {}, f).then(
        (result) => {
          settled = true;
          return { result };
        },
        (error: unknown) => {
          settled = true;
          return { error };
        }
      );
      while (Atomics.load(gate, 0) === 0 && !settled) await nextTurn();
      expect(Atomics.load(gate, 0), 'W1 did not reach its actual post-COMMIT gate.').toBe(1);
      expect(settled).toBe(false);
      expect(restoreCommitInterception.replied).toBe(false);
      expect(Atomics.load(gate, 3)).toBe(2);
      const committed = tuple();
      expect(committed.workspace_registry).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            workspace_id: workspaceId,
            lifecycle_state: 'active',
            active_db_generation: 2,
          }),
        ])
      );
      expect(committed.idempotency_requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            request_id: f.requestId,
            command_name: 'workspace.backup-restore',
          }),
        ])
      );
      const selected = workspaceDbPath(f.dataRoot, workspaceId);
      expect(selected).not.toBe(predecessor);
      const bytes = readFileSync(selected);
      expect(readFileSync(predecessor)).toEqual(predecessorBytes);
      const host = restoreCommitInterception.worker;
      expect(host).toBeDefined();
      await host!.terminate();
      // The worker reply is unknown, but the exact committed W1 receipt is readable.
      expect(await command).toMatchObject({
        result: { command: 'restore', disposition: 'restored', workspaceId },
      });
      expect(nativeFailure).toMatchObject({ code: 'unavailable', commit: 'unknown' });
      expect(restoreCommitInterception.replied).toBe(false);
      expect(tuple()).toEqual(committed);
      expect(readFileSync(selected)).toEqual(bytes);
      restoreCommitInterception.selected = undefined;
      await shutdownControlStoreWorkerClient();
      await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
        command: 'restore',
        disposition: 'restored',
        workspaceId,
      });
      // Recovery reaps the prior generation and only its W7 inventory. The W1 receipt survives.
      const ids = committed.idempotency_requests as { request_id: string; command_name: string }[];
      const inventory = ids.filter(
        (row) => row.command_name === 'workspace.backup-restore' && row.request_id === workspaceId
      );
      expect(inventory).toHaveLength(1);
      expect(tuple()).toEqual({
        ...committed,
        idempotency_requests: ids.filter((row) => row !== inventory[0]),
      });
      expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(selected);
      expect(readFileSync(selected)).toEqual(bytes);
    } finally {
      writer.mockRestore();
      restoreCommitInterception.selected = undefined;
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
      if (restoreCommitInterception.worker) await restoreCommitInterception.worker.terminate();
      await command;
    }
  }, 120_000);

  it.each(['freeze-released', 'registry-deleted'] as const)(
    'refuses to select a W1 generation after %s at the deferred Core post',
    async (fault) => {
      const f = await fixture();
      await archiveRestorePredecessor(f);
      const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
      const predecessorBytes = readFileSync(predecessor);
      const client = getControlStoreWorkerClient();
      const freeze = vi.spyOn(client, 'tryFreezeWorkspaceAfterDrain');
      const write = client.write.bind(client);
      const queued = Promise.withResolvers<() => void>();
      let paused = false;
      const expectedW1Key = JSON.stringify(['workspace.backup-restore', workspaceId, f.requestId]);
      const writes = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
        if (
          paused ||
          args[3]?.originalKey?.kind !== 'receipt' ||
          args[3].originalKey.scope !== workspaceId ||
          args[3].originalKey.key !== expectedW1Key
        )
          return write(...args);
        paused = true;
        const resume = await client.pauseForDataRootBackup(args[0]);
        const pending = write(...args);
        queued.resolve(resume);
        return pending;
      });
      const posts = vi.spyOn(Worker.prototype, 'postMessage');
      const postedW1 = () =>
        posts.mock.calls.filter(
          ([message]) =>
            isCoreWriteWireCommandEnvelope(message) &&
            message.operation === 'write' &&
            message.originalKey.kind === 'receipt' &&
            message.originalKey.scope === workspaceId &&
            message.originalKey.key === expectedW1Key
        );
      const outcome = runCli(f.argv, () => {}, f).then(
        (result) => ({ result }),
        (error: unknown) => ({ error })
      );
      let resume: (() => void) | undefined;
      try {
        resume = await Promise.race([
          queued.promise,
          outcome.then(() => {
            throw new Error('Restore did not reach the deferred W1 post.');
          }),
        ]);
        expect(postedW1()).toEqual([]);
        expect(freeze).toHaveBeenCalledTimes(1);
        const original = await freeze.mock.results[0]!.value;
        if (original.status !== 'frozen') throw new Error('Expected the real W1 freeze.');
        if (fault === 'freeze-released') {
          original.release();
          expect(client.ownsWorkspaceFreeze(f.dataRoot, workspaceId, original)).toBe(false);
        } else {
          const core = openCoreDb(f.dataRoot);
          try {
            retireLegacyRegistryFixture(core, f.ownerId);
          } finally {
            core.sqlite.close();
          }
        }
        const registry = rows(coreDbPath(f.dataRoot), 'workspace_registry');
        resume();
        expect(await outcome).toMatchObject({ error: { code: 'recovery-required' } });
        expect(postedW1()).toHaveLength(fault === 'freeze-released' ? 0 : 1);
        expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
        expect(readFileSync(predecessor)).toEqual(predecessorBytes);
        expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(registry);
        expect(rows(coreDbPath(f.dataRoot), 'idempotency_requests')).not.toContainEqual(
          expect.objectContaining({ request_id: f.requestId })
        );
      } finally {
        resume?.();
        await outcome;
        posts.mockRestore();
        writes.mockRestore();
        freeze.mockRestore();
      }
    },
    120_000
  );

  it('rolls restore pause history, queued and denied cancellation, Audit and result back together after late admission failure', async () => {
    let scheduleId = '';
    let queuedId = '';
    let deniedId = '';
    let cancelledId = '';
    let siblingQueueId = '';
    const f = await fixture(false, false, false, async (core, ownerId) => {
      const instant = '2026-10-21T09:30:00.000Z';
      const schedules = new AutomationStore(core, () => instant);
      const schedule = await schedules.createAutomation(ownerId, {
        name: 'Captured definition',
        workspaceId,
        threadId: DEMO_THREAD_ID,
        intervalSeconds: 60,
        prompt: 'Restored work must stay interrupted.',
      });
      scheduleId = schedule.id;
      await schedules.updateAutomation(ownerId, schedule.id, {
        expectedRevision: 1,
        status: 'active',
        scheduledAt: instant,
      });
      const at = '2026-10-21T10:00:00.000Z';
      const [slot] = await schedules.collectScanCandidates(at);
      await schedules.settle(slot!, { kind: 'refused', reason: 'thread_busy', at });
    });
    const siblingWorkspace = await f.store.createWorkspace('W1 scheduling sibling');
    {
      const current = f;
      const siblingId = siblingWorkspace.id;
      const core = openCoreDb(current.dataRoot);
      try {
        recordWorkspaceOwnerMembership({
          coreDb: core,
          workspaceId: siblingId,
          ownerUserId: current.ownerId,
        });
        const siblingThread = await current.store.createThread(siblingId, 'Current sibling queue');
        // Quiesce before injecting the orphaned admissions that W1 has to cancel.
        await archiveRestorePredecessor(f);
        for (const [kind, selectedWorkspaceId, threadId] of [
          ['queued', workspaceId, DEMO_THREAD_ID],
          ['denied', workspaceId, DEMO_THREAD_ID],
          ['cancelled', workspaceId, DEMO_THREAD_ID],
          ['sibling', siblingId, siblingThread.id],
        ] as const) {
          const queueEntryId = randomUUID();
          const fixtureTurnId = allocateEntityId('tu');
          createSchedulerAdmissionEntry(core, {
            backendId: 'nanohost',
            queueEntryId,
            requestId: randomUUID(),
            requestedAgentId: 'agent_codex_host',
            triggerActor: { kind: 'user', id: current.ownerId },
            inputRef: schedulerFixtureInput(
              selectedWorkspaceId,
              fixtureTurnId,
              'Retain the original recovery queue boundary.'
            ),
            workspaceId: selectedWorkspaceId,
            threadId,
            turnId: fixtureTurnId,
          });
          if (kind === 'queued') queuedId = queueEntryId;
          if (kind === 'denied') {
            deniedId = queueEntryId;
            denySchedulerAdmissionEntry(core, { queueEntryId, denialReason: 'authority-denied' });
          }
          if (kind === 'cancelled') {
            cancelledId = queueEntryId;
            cancelSchedulerAdmissionEntry(core, { workspaceId, queueEntryId });
          }
          if (kind === 'sibling') siblingQueueId = queueEntryId;
        }
      } finally {
        core.sqlite.close();
      }
    }

    const core = openCoreDb(f.dataRoot);
    onTestFinished(() => core.sqlite.close());
    const corePath = coreDbPath(f.dataRoot);
    const tuple = (): Record<string, Record<string, unknown>[]> =>
      Object.fromEntries(
        [
          'control_executions',
          'control_execution_steps',
          'workspace_registry',
          'workspace_members',
          'scheduler_admission_entries',
          'scheduler_execution_attempts',
          'audit_events',
          'idempotency_requests',
        ].map((table) => [table, rows(corePath, table) as Record<string, unknown>[]])
      );
    const before = tuple();
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    const predecessorReader = openWorkspaceReadDb(f.dataRoot, workspaceId);
    onTestFinished(() => {
      if (predecessorReader.sqlite.open) predecessorReader.sqlite.close();
    });
    const placed = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
    const sibling = inventoryRegularFiles(join(f.dataRoot, 'workspaces', siblingWorkspace.id));
    core.sqlite.exec(`CREATE TRIGGER restore_terminal_failure
      BEFORE INSERT ON idempotency_requests
      WHEN NEW.command_name='workspace.backup-restore'
        AND EXISTS (SELECT 1 FROM workspace_registry WHERE workspace_id = NEW.response_id
          AND lifecycle_state = 'active' AND active_db_generation = 2)
        AND 2 = (SELECT count(*) FROM scheduler_admission_entries WHERE queue_entry_id IN ('${queuedId}', '${deniedId}') AND status = 'cancelled')
        AND EXISTS (SELECT 1 FROM audit_events WHERE request_id = NEW.request_id AND action = 'workspace.restore')
      BEGIN SELECT RAISE(ABORT, 'RESTORE_TERMINAL_FAULT'); END`);
    const native = getControlStoreWorkerClient();
    const freezes = vi.spyOn(native, 'tryFreezeWorkspaceAfterDrain');
    const write = native.write.bind(native);
    let checkedRollbackFreeze = false;
    const writes = vi.spyOn(native, 'write').mockImplementation(async (...args) => {
      const selector = args[1][0]?.parameters;
      if (selector?.[0] === 'archived' && selector.includes('restoring')) {
        const freeze = await freezes.mock.results[0]!.value;
        if (freeze.status !== 'frozen') throw new Error('Expected the real W2 freeze.');
        expect(native.ownsWorkspaceFreeze(f.dataRoot, workspaceId, freeze)).toBe(true);
        checkedRollbackFreeze = true;
      }
      return write(...args);
    });
    try {
      await expect(runCli(f.argv, () => {}, f)).rejects.toBeInstanceOf(Error);
      expect(checkedRollbackFreeze).toBe(true);
    } finally {
      writes.mockRestore();
      freezes.mockRestore();
    }
    const failed = tuple();
    const assertRegistry = (
      snapshot: typeof failed,
      state: 'archived' | 'active',
      generation: number,
      addedRevisions: number
    ) => {
      const selected = snapshot.workspace_registry!.find((row) => row.workspace_id === workspaceId);
      expect(selected?.updated_at).toEqual(expect.any(String));
      expect(snapshot.workspace_registry).toEqual(
        before.workspace_registry!.map((row) =>
          row.workspace_id === workspaceId
            ? {
                ...row,
                lifecycle_state: state,
                active_db_generation: generation,
                revision: Number(row.revision) + addedRevisions,
                updated_at: selected?.updated_at,
              }
            : row
        )
      );
    };
    assertRegistry(failed, 'archived', 1, 2);
    const beforeRevision = Number(
      before.workspace_registry!.find((row) => row.workspace_id === workspaceId)!.revision
    );
    const expectedW7Key = formatCoreWriteReceiptKey({
      kind: 'receipt',
      scope: workspaceId,
      key: JSON.stringify([restoreInventoryCommand, workspaceId, 'W7', beforeRevision]),
    });
    const addedW7Receipts = (failed.idempotency_requests as Array<Record<string, unknown>>).filter(
      (row) => row.request_key === expectedW7Key
    );
    expect(addedW7Receipts).toHaveLength(1);
    expect(addedW7Receipts[0]).toMatchObject({
      command_name: 'core-write.receipt',
      request_key: expectedW7Key,
      request_id: JSON.stringify([restoreInventoryCommand, workspaceId, 'W7', beforeRevision]),
    });
    expect({
      ...failed,
      workspace_registry: before.workspace_registry,
      idempotency_requests: (failed.idempotency_requests as Array<Record<string, unknown>>).filter(
        (row) => row.request_key !== expectedW7Key
      ),
    }).toEqual(before);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', siblingWorkspace.id))).toEqual(
      sibling
    );
    expect(
      isWorkspaceMutationGateClosed(getControlStoreWorkerClient(), f.dataRoot, workspaceId)
    ).toBe(true);
    await expect(f.store.createThread(workspaceId, 'Still archived')).rejects.toBeInstanceOf(Error);
    predecessorReader.sqlite.close();
    core.sqlite.exec('DROP TRIGGER restore_terminal_failure');
    core.sqlite.pragma('query_only = ON');
    const result = await runCli(f.argv, () => {}, f);
    expect(result).toMatchObject({ disposition: 'restored', workspaceId });
    const committed = tuple();
    const selected = workspaceDbPath(f.dataRoot, workspaceId);
    const restored = rows(selected, 'recurring_schedules') as Array<{ record_json: string }>;
    expect(restored).toContainEqual(
      expect.objectContaining({
        id: scheduleId,
        status: 'paused',
        revision: 3,
        next_scheduled_at: null,
      })
    );
    expect(JSON.parse(restored[0]!.record_json)).toMatchObject({
      id: scheduleId,
      authorization: null,
      nextScheduledAt: null,
      status: 'paused',
      revision: 3,
    });
    const originalHistory = rows(
      join(f.bundleRoot, 'db/workspace.sqlite'),
      'recurring_occurrences'
    );
    expect(originalHistory).toEqual([
      expect.objectContaining({ kind: 'range' }),
      expect.objectContaining({ kind: 'slot' }),
    ]);
    expect(rows(selected, 'recurring_occurrences')).toEqual(originalHistory);
    expect(committed.audit_events!.length).toBeGreaterThan(before.audit_events!.length);
    for (const queue_entry_id of [queuedId, deniedId, cancelledId])
      expect(committed.scheduler_admission_entries).toContainEqual(
        expect.objectContaining({
          queue_entry_id,
          status: 'cancelled',
        })
      );
    expect(committed.scheduler_admission_entries).toContainEqual(
      (before.scheduler_admission_entries as { queue_entry_id: string }[]).find(
        (row) => row.queue_entry_id === siblingQueueId
      )
    );
    assertRegistry(committed, 'active', 2, 4);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).not.toBe(predecessor);
    expect(committed.workspace_members).toEqual(before.workspace_members);
    const receipt = committed.idempotency_requests!.find((row) => row.request_id === f.requestId);
    expect(receipt).toMatchObject({ command_name: 'workspace.backup-restore' });
    expect(JSON.parse(receipt!.response_json as string)).toMatchObject({
      disposition: 'restored',
      workspaceId,
    });
    await expect(runCli(f.argv, () => {}, f)).resolves.toEqual(result);
    expect(tuple()).toEqual(committed);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', siblingWorkspace.id))).toEqual(
      sibling
    );
  }, 120_000);

  it('W1 readmission opens the validated selected generation and preserves independent scope failures', async () => {
    const f = await fixture();
    const sibling = await f.store.createWorkspace('Readmission healthy sibling');
    const core = openCoreDb(f.dataRoot);
    try {
      recordWorkspaceOwnerMembership({
        coreDb: core,
        workspaceId: sibling.id,
        ownerUserId: f.ownerId,
      });
    } finally {
      core.sqlite.close();
    }
    const siblingBefore = f.store.getWorkspace(sibling.id);
    const staleThread = await f.store.createThread(workspaceId, 'Newer than the restored snapshot');
    const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
    const config = readFileSync(configPath);
    const canonical = workspaceDbPath(f.dataRoot, workspaceId);
    await expectArchiveFirst(f, f.argv);
    expect(f.store.getThread(workspaceId, staleThread.id)).toEqual(staleThread);
    await archiveRestorePredecessor(f);
    await expect(f.store.createThread(workspaceId, 'Still closed')).rejects.toBeInstanceOf(Error);
    const refusedSibling = allocateEntityId('ws');
    refuseScope(f.dataRoot, { scope: 'workspace', id: refusedSibling, check: 'database' });
    refuseScope(f.dataRoot, { scope: 'workspace', id: workspaceId, check: 'index' });
    const independent = scopeAdmissionFailures(f.dataRoot);

    const report = await runCli(f.argv, () => {}, f);
    expect(report).toMatchObject({ disposition: 'restored', workspaceId });
    const selected = workspaceDbPath(f.dataRoot, workspaceId);
    expect(selected).not.toBe(canonical);
    expect(scopeAdmissionFailures(f.dataRoot)).toEqual(independent);
    expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(true);
    expect(f.store.getWorkspace(workspaceId).id).toBe(workspaceId);
    expect(() => f.store.getThread(workspaceId, staleThread.id)).toThrow();
    expect(readFileSync(configPath)).toEqual(config);
    expect(f.store.getWorkspace(sibling.id)).toEqual(siblingBefore);
    await expect(
      f.store.createThread(workspaceId, 'Recovered target accepts fresh work')
    ).resolves.toMatchObject({ name: 'Recovered target accepts fresh work' });
    await expect(f.store.createThread(sibling.id, 'Sibling remains usable')).resolves.toMatchObject(
      { name: 'Sibling remains usable' }
    );
  }, 120_000);

  it('W1 replay cannot reopen a later Archived generation or publish an invalid candidate', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const committed = await runCli(f.argv, () => {}, f);
    expect(committed).toMatchObject({ disposition: 'restored', workspaceId });
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    const bytes = readFileSync(predecessor);
    const registry = () => rows(coreDbPath(f.dataRoot), 'workspace_registry');
    const receipts = () => rows(coreDbPath(f.dataRoot), 'idempotency_requests');
    const expectOnlyW7ReceiptDelta = (
      after: Array<Record<string, unknown>>,
      previous: Array<Record<string, unknown>>,
      predecessorRevision: number
    ) => {
      const expectedKey = formatCoreWriteReceiptKey({
        kind: 'receipt',
        scope: workspaceId,
        key: JSON.stringify([restoreInventoryCommand, workspaceId, 'W7', predecessorRevision]),
      });
      const added = after.filter((row) => row.request_key === expectedKey);
      expect(added).toHaveLength(1);
      expect(added[0]).toMatchObject({
        command_name: 'core-write.receipt',
        request_key: expectedKey,
        request_id: JSON.stringify([
          restoreInventoryCommand,
          workspaceId,
          'W7',
          predecessorRevision,
        ]),
      });
      expect(after.filter((row) => row.request_key !== expectedKey)).toEqual(previous);
    };
    const before = registry();
    const receipt = receipts();
    expect(before).toContainEqual(
      expect.objectContaining({
        workspace_id: workspaceId,
        lifecycle_state: 'archived',
      })
    );
    await expect(runCli(f.argv, () => {}, f)).resolves.toEqual(committed);
    expect(registry()).toEqual(before);
    expect(receipts()).toEqual(receipt);
    await expect(f.store.createThread(workspaceId, 'Replay opened nothing')).rejects.toBeInstanceOf(
      Error
    );

    const requestId = randomUUID();
    const argv = f.argv.map((arg) => (arg === f.requestId ? requestId : arg));
    const portable = join(f.bundleRoot, 'db', 'workspace.sqlite');
    const portableBytes = readFileSync(portable);
    const native = new Database(portable, { fileMustExist: true });
    try {
      const retainedThread = native
        .prepare('SELECT record_json FROM control_threads WHERE id=?')
        .pluck()
        .get(DEMO_THREAD_ID) as string;
      expect(JSON.parse(retainedThread)).toMatchObject({ id: DEMO_THREAD_ID });
      native
        .prepare('UPDATE control_threads SET record_json=? WHERE id=?')
        .run('{}', DEMO_THREAD_ID);
    } finally {
      native.close();
    }
    const corrupted = readFileSync(portable);
    const inventory = f.manifest.inventory.map((entry) =>
      entry.path === 'db/workspace.sqlite'
        ? { ...entry, bytes: corrupted.length, sha256: sha(corrupted) }
        : entry
    );
    f.writeManifest({ ...f.manifest, inventory, inventoryDigest: sha(JSON.stringify(inventory)) });
    const beforeCorruptRevision = Number(
      registry().find((row) => row.workspace_id === workspaceId)!.revision
    );
    await expect(runCli(argv, () => {}, f)).rejects.toBeInstanceOf(WorkspaceRecoveryError);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
    expect(readFileSync(predecessor)).toEqual(bytes);
    const afterCorruptReceipts = receipts();
    expectOnlyW7ReceiptDelta(afterCorruptReceipts, receipt, beforeCorruptRevision);

    writeFileSync(portable, portableBytes);
    f.writeManifest();
    const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
    const config = readFileSync(configPath);
    writeFileSync(configPath, '{ invalid restored config');
    const beforeInvalidConfigRevision = Number(
      registry().find((row) => row.workspace_id === workspaceId)!.revision
    );
    await expect(runCli(argv, () => {}, f)).rejects.toBeInstanceOf(WorkspaceRecoveryError);
    expect(readFileSync(configPath, 'utf8')).toBe('{ invalid restored config');
    writeFileSync(configPath, config);
    const after = registry().find((row) => row.workspace_id === workspaceId);
    expect(after).toMatchObject({ lifecycle_state: 'archived', active_db_generation: 2 });
    expect(readFileSync(predecessor)).toEqual(bytes);
    expectOnlyW7ReceiptDelta(receipts(), afterCorruptReceipts, beforeInvalidConfigRevision);
    await expect(
      f.store.createThread(workspaceId, 'Invalid candidate opened nothing')
    ).rejects.toBeInstanceOf(Error);
  }, 120_000);

  it('WM target admission: candidate metadata refusal preserves the original Workspace and history', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const originalIdentity = statSync(originalPath);
    const originalBytes = sha(readFileSync(originalPath));
    const originalWorkspace = rows(originalPath, 'control_workspaces');
    const originalThreads = rows(originalPath, 'control_threads');
    const originalTurns = rows(originalPath, 'control_turns');
    const originalMembers = rows(originalPath, 'workspace_members');
    // Fault only the verified candidate's membership reconciliation after valid owner-created setup.
    const candidatePath = join(f.bundleRoot, 'db/workspace.sqlite');
    const candidate = new Database(candidatePath, { fileMustExist: true });
    try {
      candidate.exec(`CREATE TRIGGER refuse_candidate_metadata BEFORE INSERT ON workspace_members
        BEGIN SELECT RAISE(ABORT, 'CANDIDATE_METADATA_FAULT'); END`);
    } finally {
      candidate.close();
    }
    const bytes = readFileSync(candidatePath);
    const inventory = f.manifest.inventory.map((entry) =>
      entry.path === 'db/workspace.sqlite'
        ? { ...entry, bytes: bytes.length, sha256: sha(bytes) }
        : entry
    );
    f.writeManifest({ ...f.manifest, inventory, inventoryDigest: sha(JSON.stringify(inventory)) });
    const client = getControlStoreWorkerClient();
    const coreSharing = client.coreSharing.bind(client);
    let constraintHit = false;
    const sharingSpy = vi.spyOn(client, 'coreSharing').mockImplementation(async (...args) => {
      try {
        return await coreSharing(...args);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'constraint')
          constraintHit = true;
        throw error;
      }
    });
    try {
      await refuses(f, 'recovery-required');
      expect(constraintHit).toBe(true);
    } finally {
      sharingSpy.mockRestore();
    }
    // Target preparation's pre-publication refusal rolls W2 back and leaves the Archived authority and exact history intact.
    const currentIdentity = statSync(originalPath);
    expect({ dev: currentIdentity.dev, ino: currentIdentity.ino }).toEqual({
      dev: originalIdentity.dev,
      ino: originalIdentity.ino,
    });
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(originalPath);
    expect(sha(readFileSync(originalPath))).toBe(originalBytes);
    expect(rows(originalPath, 'control_workspaces')).toEqual(originalWorkspace);
    expect(rows(originalPath, 'control_threads')).toEqual(originalThreads);
    expect(rows(originalPath, 'control_turns')).toEqual(originalTurns);
    expect(rows(originalPath, 'workspace_members')).toEqual(originalMembers);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([
      expect.objectContaining({
        workspace_id: workspaceId,
        lifecycle_state: 'archived',
        active_db_generation: 1,
      }),
    ]);
    expect(rows(coreDbPath(f.dataRoot), 'idempotency_requests')).not.toContainEqual(
      expect.objectContaining({ request_id: f.requestId })
    );
  }, 120_000);

  it('WM restore step 3: a current-safety copy failure refuses even with lost-safety acknowledgement', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const original = statSync(originalPath);
    const before = sha(readFileSync(originalPath));
    const safety = rows(originalPath, 'evidence_bundles');
    // Refuse only the private candidate's copy after valid current safety has been read.
    const candidatePath = join(f.bundleRoot, 'db/workspace.sqlite');
    const candidate = new Database(candidatePath, { fileMustExist: true });
    try {
      candidate.exec(`CREATE TRIGGER refuse_current_safety BEFORE INSERT ON evidence_bundles
        BEGIN SELECT RAISE(ABORT, 'CURRENT_SAFETY_COPY_FAULT'); END`);
    } finally {
      candidate.close();
    }
    const bytes = readFileSync(candidatePath);
    const inventory = f.manifest.inventory.map((entry) =>
      entry.path === 'db/workspace.sqlite'
        ? { ...entry, bytes: bytes.length, sha256: sha(bytes) }
        : entry
    );
    f.writeManifest({ ...f.manifest, inventory, inventoryDigest: sha(JSON.stringify(inventory)) });
    const client = getControlStoreWorkerClient();
    const recoverySafety = client.recoverySafety.bind(client);
    let constraintHit = false;
    const safetySpy = vi.spyOn(client, 'recoverySafety').mockImplementation(async (...args) => {
      try {
        return await recoverySafety(...args);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'constraint')
          constraintHit = true;
        throw error;
      }
    });
    try {
      await refuses(f, 'recovery-required', [...f.argv, '--acknowledge-lost-safety']);
      expect(constraintHit).toBe(true);
    } finally {
      safetySpy.mockRestore();
    }
    // Same-Deployment Restore step 3 preserves provable safety; acknowledgement covers loss only.
    expect(statSync(originalPath).ino).toBe(original.ino);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(originalPath);
    expect(sha(readFileSync(originalPath))).toBe(before);
    expect(rows(originalPath, 'evidence_bundles')).toEqual(safety);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([
      expect.objectContaining({
        workspace_id: workspaceId,
        lifecycle_state: 'archived',
        active_db_generation: 1,
      }),
    ]);
  }, 120_000);

  it('WM restore step 3: unavailable current config refuses replacement even with lost-safety acknowledgement', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const original = statSync(originalPath);
    const before = sha(readFileSync(originalPath));
    const safety = rows(originalPath, 'evidence_bundles');
    const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
    const savedConfig = readFileSync(configPath);
    // Current safety is readable; only the subsequent current-file copy is unavailable.
    rmSync(configPath);
    await refuses(f, 'recovery-required', [...f.argv, '--acknowledge-lost-safety']);
    expect(statSync(originalPath).ino).toBe(original.ino);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(originalPath);
    expect(sha(readFileSync(originalPath))).toBe(before);
    expect(rows(originalPath, 'evidence_bundles')).toEqual(safety);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([
      expect.objectContaining({
        workspace_id: workspaceId,
        lifecycle_state: 'archived',
        active_db_generation: 1,
      }),
    ]);
    expect(existsSync(configPath)).toBe(false);
    // Prove the missing config was the deciding fault: restoring only that file lets a fresh request succeed.
    writeFileSync(configPath, savedConfig, { mode: 0o600 });
    const freshArgv = f.argv.map((value, index, all) =>
      index > 0 && all[index - 1] === '--request-id' ? randomUUID() : value
    );
    await expect(
      runCli([...freshArgv, '--acknowledge-lost-safety'], () => {}, f)
    ).resolves.toMatchObject({ command: 'restore', disposition: 'restored', workspaceId });
  }, 120_000);

  it('WM restore preparation: a refused recovery Audit publishes no replacement or success', async () => {
    const f = await fixture(false, true);
    // Settle the live Turn/capture/call so the predecessor can Archive while the backup keeps them.
    await f.store.completeTurn(f.capturedTurnId!, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const active = openWorkspaceDb(f.dataRoot, workspaceId);
    try {
      abandonCapture(active, workspaceId, f.capturedCaptureId!);
      await openTestNativeWorkspace(active);
      await finishCapabilityCall({
        workspaceDb: active,
        callId: f.capturedCallId!,
        status: 'aborted',
      });
    } finally {
      active.sqlite.close();
    }
    await archiveRestorePredecessor(f);
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const original = statSync(originalPath);
    const before = sha(readFileSync(originalPath));
    const candidatePath = join(f.bundleRoot, 'db/workspace.sqlite');
    const candidate = new Database(candidatePath, { fileMustExist: true });
    try {
      candidate.exec(`CREATE TRIGGER refuse_recovery_audit BEFORE INSERT ON audit_events
        WHEN NEW.action = 'workspace.restore'
        BEGIN SELECT RAISE(ABORT, 'RECOVERY_AUDIT_FAULT'); END`);
    } finally {
      candidate.close();
    }
    const bytes = readFileSync(candidatePath);
    const inventory = f.manifest.inventory.map((entry) =>
      entry.path === 'db/workspace.sqlite'
        ? { ...entry, bytes: bytes.length, sha256: sha(bytes) }
        : entry
    );
    f.writeManifest({ ...f.manifest, inventory, inventoryDigest: sha(JSON.stringify(inventory)) });
    const client = getControlStoreWorkerClient();
    const recoveryCleanup = client.recoveryCleanup.bind(client);
    let constraintHit = false;
    const cleanupSpy = vi.spyOn(client, 'recoveryCleanup').mockImplementation(async (...args) => {
      try {
        return await recoveryCleanup(...args);
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'constraint')
          constraintHit = true;
        throw error;
      }
    });
    try {
      await refuses(f, 'recovery-required');
      expect(constraintHit).toBe(true);
    } finally {
      cleanupSpy.mockRestore();
    }
    // Same-Deployment Restore publishes only after complete private preparation, including Audit.
    expect(statSync(originalPath).ino).toBe(original.ino);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(originalPath);
    expect(sha(readFileSync(originalPath))).toBe(before);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual([
      expect.objectContaining({
        workspace_id: workspaceId,
        lifecycle_state: 'archived',
        active_db_generation: 1,
      }),
    ]);
    expect(rows(coreDbPath(f.dataRoot), 'idempotency_requests')).not.toContainEqual(
      expect.objectContaining({ request_id: f.requestId })
    );
  }, 120_000);

  it('WM restore step 4: a captured unfinished Turn without a Pending Request is interrupted without replacement work', async () => {
    const f = await fixture(false, true);
    expect(f.capturedTurnId).toBeDefined();
    const dbPath = workspaceDbPath(f.dataRoot, workspaceId);
    // Warm the public metadata path after fixture shutdown, without prescribing its connection owner.
    const preparing = vi.spyOn(Database.prototype, 'prepare');
    onTestFinished(() => preparing.mockRestore());
    const before = f.store.getTurnMetadata(workspaceId, DEMO_THREAD_ID, f.capturedTurnId!);
    const readers = [
      ...new Set(
        (preparing.mock.contexts as Database.Database[]).filter(
          (sqlite) => sqlite.readonly && sqlite.name === dbPath
        )
      ),
    ];
    preparing.mockRestore();
    expect(before.status).toBe('running');
    expect(readers).toHaveLength(1);
    const reader = readers[0]!;
    const wasRetained = reader.open;
    const original = statSync(dbPath);
    let closedAt: { dev: number; ino: number } | undefined;
    const close = reader.close;
    const closing = vi.spyOn(reader, 'close').mockImplementation(function (
      this: Database.Database
    ) {
      if (this === reader) {
        const current = statSync(dbPath, { throwIfNoEntry: false });
        if (current) closedAt = { dev: current.dev, ino: current.ino };
      }
      return close.call(this);
    });
    onTestFinished(() => closing.mockRestore());
    expect(rows(dbPath, 'pending_requests')).toEqual([]);
    const beforeTurns = rows(dbPath, 'control_turns');
    const beforeAdmissions = rows(coreDbPath(f.dataRoot), 'scheduler_admission_entries');
    const beforeAttempts = rows(coreDbPath(f.dataRoot), 'scheduler_execution_attempts');
    await expectArchiveFirst(f, f.argv);
    expect(rows(dbPath, 'control_turns')).toEqual(beforeTurns);
    // The live Turn ends before Archive. The immutable backup still contains its in-flight state.
    await f.store.completeTurn(f.capturedTurnId!, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    const active = openWorkspaceDb(f.dataRoot, workspaceId);
    try {
      abandonCapture(active, workspaceId, f.capturedCaptureId!);
      await openTestNativeWorkspace(active);
      await finishCapabilityCall({
        workspaceDb: active,
        callId: f.capturedCallId!,
        status: 'aborted',
      });
    } finally {
      active.sqlite.close();
    }
    await archiveRestorePredecessor(f);
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
      disposition: 'restored',
      workspaceId,
    });
    // COORD07:1x: retained readers close while the final path still names the predecessor.
    expect(reader.open).toBe(false);
    if (wasRetained) expect(closedAt).toEqual({ dev: original.dev, ino: original.ino });
    const selected = workspaceDbPath(f.dataRoot, workspaceId);
    expect(selected).not.toBe(dbPath);
    const replacement = statSync(selected);
    expect({ dev: replacement.dev, ino: replacement.ino }).not.toEqual({
      dev: original.dev,
      ino: original.ino,
    });
    const restored = readNativeTurnHistory(
      nativeProductScope(f.dataRoot, { kind: 'workspace', workspaceId }),
      f.capturedTurnId!
    )!.turn;
    expect(restored).toMatchObject({
      id: f.capturedTurnId,
      owner: { kind: 'workspace', workspaceId },
      threadId: DEMO_THREAD_ID,
      status: 'interrupted',
      completedAt: expect.any(String),
    });
    expect(f.store.getTurnMetadata(workspaceId, DEMO_THREAD_ID, f.capturedTurnId!)).toMatchObject({
      id: f.capturedTurnId,
      owner: { kind: 'workspace', workspaceId },
      threadId: DEMO_THREAD_ID,
      status: 'interrupted',
      completedAt: restored.completedAt,
    });
    expect(rows(selected, 'control_turns')).toHaveLength(beforeTurns.length);
    expect(rows(selected, 'pending_requests')).toEqual([]);
    expect(rows(selected, 'control_executions')).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'scheduler_admission_entries')).toEqual(beforeAdmissions);
    expect(rows(coreDbPath(f.dataRoot), 'scheduler_execution_attempts')).toEqual(beforeAttempts);
    // Restore step 4 retains uncertain effects as unknown and closes captured protection without replay.
    expect(rows(selected, 'capability_calls')).toEqual([
      expect.objectContaining({
        call_id: f.capturedCallId,
        status: 'unknown',
        error_code: 'capability_call_recovered_after_restart',
      }),
    ]);
    expect(rows(selected, 'workspace_capture_records')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capture_id: f.capturedCaptureId, state: 'finished' }),
      ])
    );
    expect(rows(selected, 'audit_events')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability_call_id: f.capturedCallId,
          action: 'capability.finish',
          outcome: 'unknown',
        }),
        expect.objectContaining({ action: 'workspace.restore', outcome: 'succeeded' }),
      ])
    );
  }, 120_000);

  it.each([
    {
      history: 'absent',
      outcome: 'succeeded',
      decision: 'removable',
      reason: 'cancelled-admission',
    },
    {
      history: 'retained-turn',
      outcome: 'succeeded',
      decision: 'refused',
      reason: 'mismatched-turn-lineage',
    },
    { history: 'corrupt', outcome: 'blocked', decision: 'refused', reason: 'unreadable-history' },
  ] as const)(
    'WM restore / scheduler maintenance: $history predecessor history preserves the global absence proof',
    async ({ history, outcome, decision, reason }) => {
      const f = await fixture();
      const sibling = await f.store.createWorkspace('Healthy checkpoint-maintenance sibling');
      const thread = await f.store.createThread(sibling.id, 'Failed pre-admission Task');
      const identity = {
        workspaceId: sibling.id,
        threadId: thread.id,
        turnId: allocateEntityId('tu'),
      };
      const requestId = randomUUID();
      // The Turn is newer than the backup cut and survives restore only in the predecessor.
      if (history === 'retained-turn') {
        await f.store.createTurn(
          workspaceId,
          DEMO_THREAD_ID,
          'Retained contradictory Turn',
          { kind: 'user', id: f.ownerId },
          null,
          { turnId: identity.turnId }
        );
        await f.store.completeTurn(identity.turnId, {
          status: 'completed',
          completedAt: new Date().toISOString(),
        });
      }
      await shutdownControlStoreWorkerClient();
      const core = openCoreDb(f.dataRoot);
      const siblingDb = openWorkspaceDb(f.dataRoot, sibling.id);
      try {
        recordWorkspaceOwnerMembership({
          coreDb: core,
          workspaceId: sibling.id,
          ownerUserId: f.ownerId,
        });
        const queueEntryId = `restore-maintenance-${requestId}`;
        createSchedulerAdmissionEntry(core, {
          backendId: 'nanohost',
          queueEntryId,
          requestId,
          requestedAgentId: 'agent_codex_host',
          triggerActor: { kind: 'user', id: f.ownerId },
          inputRef: schedulerFixtureInput(
            identity.workspaceId,
            identity.turnId,
            'Cancelled before Turn publication.'
          ),
          ...identity,
        });
        cancelSchedulerAdmissionEntry(core, { queueEntryId, workspaceId: sibling.id });
        await openTestNativeWorkspace(siblingDb);
        await upsertWorkerCheckpoint(siblingDb, {
          ...identity,
          requestId,
          requestInputHash: `sha256:${requestId}`,
          stage: 'failed',
          stopReason: 'error',
          workerSessionId: null,
          goalId: null,
          taskId: null,
          iteration: 0,
          contextDigest: null,
        });
        // The stopped cleanup must prove global absence through an existing Server-work journal.
        const serverWork = await getControlStoreWorkerClient().provisionServerOwner(
          f.dataRoot,
          serverWorkStorageDescriptor
        );
        expect(serverWork).toEqual({ state: 'ready', owner: 'server-work' });
      } finally {
        await shutdownControlStoreWorkerClient();
        siblingDb.sqlite.close();
        core.sqlite.close();
      }
      const backupRoot = join(f.root, 'checkpoint-backups');
      if (history === 'absent') {
        await expect(
          cleanCancelledAdmissionTaskCheckpoints({
            dataRoot: f.dataRoot,
            backupRoot,
            checkpoints: [identity],
          })
        ).resolves.toMatchObject({
          outcome: 'succeeded',
          rows: [{ ...identity, decision: 'removable', reason: 'cancelled-admission' }],
        });
      }
      await archiveRestorePredecessor(f);
      const canonicalRootsBefore = readdirSync(join(f.dataRoot, 'workspaces')).sort();
      const predecessorDb = workspaceDbPath(f.dataRoot, workspaceId);
      const originalWorkspaceBytes = sha(readFileSync(predecessorDb));
      const remove = storageFiles.removeIdentifiedCanonicalEntry;
      const reap = vi
        .spyOn(storageFiles, 'removeIdentifiedCanonicalEntry')
        .mockImplementation((entry, parent) => {
          if (entry.path === predecessorDb) throw new Error('Retain the exact W1 predecessor.');
          return remove(entry, parent);
        });
      try {
        await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
          disposition: 'restored',
        });
        expect(reap).toHaveBeenCalledWith(
          expect.objectContaining({ path: predecessorDb }),
          expect.any(String)
        );
      } finally {
        reap.mockRestore();
      }
      expect(workspaceDbPath(f.dataRoot, workspaceId)).not.toBe(predecessorDb);
      expect(sha(readFileSync(predecessorDb))).toBe(originalWorkspaceBytes);
      expect(rows(predecessorDb, 'control_workspaces')).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: workspaceId })])
      );
      if (history === 'retained-turn') {
        expect(rows(predecessorDb, 'control_turns')).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: identity.turnId })])
        );
        expect(rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_turns')).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ id: identity.turnId })])
        );
      }
      if (history === 'corrupt') {
        // Corrupt stopped retained metadata; production writers and constraints stay unchanged.
        const db = new Database(predecessorDb, { fileMustExist: true });
        try {
          db.pragma('ignore_check_constraints = ON');
          expect(
            db
              .prepare('UPDATE control_threads SET record_json = ? WHERE id = ?')
              .run('{', DEMO_THREAD_ID).changes
          ).toBe(1);
        } finally {
          db.close();
        }
      }
      const predecessorBytes = sha(readFileSync(predecessorDb));
      const siblingPath = workspaceDbPath(f.dataRoot, sibling.id);
      const checkpointsBefore = rows(siblingPath, 'worker_turn_checkpoints');
      const siblingTurnsBefore = rows(siblingPath, 'control_turns');
      const admissionsBefore = rows(coreDbPath(f.dataRoot), 'scheduler_admission_entries');
      const attemptsBefore = rows(coreDbPath(f.dataRoot), 'scheduler_execution_attempts');
      const result = await cleanCancelledAdmissionTaskCheckpoints({
        dataRoot: f.dataRoot,
        backupRoot,
        checkpoints: [identity],
      });
      expect(result).toMatchObject({
        applied: false,
        backupRoot: null,
        outcome,
        removedCount: 0,
        rows: [{ ...identity, decision, reason }],
      });
      expect(rows(siblingPath, 'worker_turn_checkpoints')).toEqual(checkpointsBefore);
      expect(rows(siblingPath, 'control_turns')).toEqual(siblingTurnsBefore);
      expect(rows(coreDbPath(f.dataRoot), 'scheduler_admission_entries')).toEqual(admissionsBefore);
      expect(rows(coreDbPath(f.dataRoot), 'scheduler_execution_attempts')).toEqual(attemptsBefore);
      expect(sha(readFileSync(predecessorDb))).toBe(predecessorBytes);
      expect(readdirSync(join(f.dataRoot, 'workspaces')).sort()).toEqual(canonicalRootsBefore);
      expect(existsSync(backupRoot)).toBe(false);
      if (history === 'absent') {
        storageFiles.removeAuthoredFileSync(predecessorDb);
        expect(existsSync(predecessorDb)).toBe(false);
        await expect(
          cleanCancelledAdmissionTaskCheckpoints({
            apply: true,
            dataRoot: f.dataRoot,
            backupRoot,
            checkpoints: [identity],
          })
        ).resolves.toMatchObject({
          outcome: 'blocked',
          removedCount: 0,
          rows: [
            {
              ...identity,
              decision: 'refused',
              reason: 'predecessor-history-unproved',
              nextAction: 'workspace.archive then workspace.delete',
            },
          ],
        });
        expect(rows(siblingPath, 'worker_turn_checkpoints')).toEqual(checkpointsBefore);
        expect(existsSync(backupRoot)).toBe(false);
        const coreDb = openCoreDb(f.dataRoot);
        try {
          await openAdmittedTestNanoHost(coreDb);
          const owner = {
            coreDb,
            workspaceId: sibling.id,
            store: f.store,
            deletion: {
              admission: new FileStorageAdmission(f.dataRoot, () => 0n),
              release: f.manifest.release,
            },
          };
          const actor = { kind: 'user' as const, userId: f.ownerId };
          const archived = await archiveWorkspace(owner, actor, false);
          expect(archived.state).toBe('archived');
          expect(rows(siblingPath, 'worker_turn_checkpoints')).toEqual(checkpointsBefore);
          const result = await deleteWorkspaceGeneration(
            owner,
            actor,
            readWorkspaceLifecycle(coreDb.sqlite, sibling.id)!.revision,
            randomUUID()
          );
          expect(result.cleaned).toBe(true);
          expect(readWorkspaceLifecycle(coreDb.sqlite, sibling.id)?.state).toBe('deleted');
          expect(existsSync(siblingPath)).toBe(false);
          const bundleRoot = join(
            f.dataRoot,
            'server/backups/workspaces',
            sibling.id,
            result.recoveryBackupId
          );
          await withVerifiedWorkspaceBackupBundle(
            {
              bundleRoot,
              stagingParent: f.root,
              admission: owner.deletion.admission,
              expectedRelease: owner.deletion.release,
              supportedDatabaseFormats: WORKSPACE_BACKUP_DATABASE_FORMATS,
            },
            async (backup) => {
              expect(backup.manifestDigest).toBe(result.recoveryBackupManifestDigest);
              const saved = join(f.root, 'retained-checkpoint.sqlite');
              const bytes = [];
              for await (const part of backup.readFile('db/workspace.sqlite')) bytes.push(part);
              writeFileSync(saved, Buffer.concat(bytes));
              expect(rows(saved, 'worker_turn_checkpoints')).toEqual(checkpointsBefore);
            }
          );
        } finally {
          coreDb.sqlite.close();
        }
      }
    },
    120_000
  );

  it.each(['old-owner', 'current-owner'] as const)(
    'WM 377–381: current registry, membership, grants, restrictions, holds and expiry win over backup state (%s)',
    async (backupOwner) => {
      const f = await fixture();
      const core = openCoreDb(f.dataRoot);
      revokeOpenKitAccessTokenRecord(core, f.credential.tokenId);
      const currentOwner = backupOwner === 'old-owner' ? allocateEntityId('usr') : f.ownerId;
      const changedAt = new Date().toISOString();
      if (backupOwner === 'old-owner') {
        core.sqlite.transaction(() => {
          core.sqlite
            .prepare(`INSERT INTO users
        (id, kind, display_name, email, email_verified, created_at, updated_at, status)
        VALUES (?, 'human', 'Current owner', ?, 0, ?, ?, 'active')`)
            .run(currentOwner, `${currentOwner}@example.invalid`, Date.now(), Date.now());
        })();
        admitPlacementTestMember(core, workspaceId, currentOwner, new Date(changedAt));
        core.sqlite
          .prepare(`UPDATE workspace_registry SET owner_user_id=?, revision=revision+1, updated_at=?
        WHERE workspace_id=?`)
          .run(currentOwner, changedAt, workspaceId);
        removePlacementTestMember(core, workspaceId, f.ownerId, new Date(changedAt));
      }
      core.sqlite.close();
      const db = openWorkspaceDb(f.dataRoot, workspaceId);
      try {
        recordWorkspaceEvidenceBundle(db, {
          id: 'evb_current_hold',
          workspaceId,
          threadId: null,
          goalId: null,
          turnId: null,
          launchId: null,
          backendType: null,
          sourceKind: 'legal-hold',
          summary: 'Current hold',
          rawEvidenceRefs: [],
          redactedEvidenceRefs: [],
          contentDigests: [],
          retentionClass: 'legal-hold',
          sensitivityClass: 'restricted',
          importStatus: 'collected',
          requiredFeatures: [],
          createdAt: new Date().toISOString(),
        });
        expect(
          compactWorkspaceEvidenceBundles({
            workspaceDb: db,
            workspaceId,
            olderThan: '2021-01-01T00:00:00.000Z',
          })
        ).toEqual({ expiredCount: 1 });
      } finally {
        db.sqlite.close();
      }
      const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
      const policy = managedThreadPolicy({
        workspaceId,
        threadId: DEMO_THREAD_ID,
        userId: f.ownerId,
      });
      const priorConfig = WorkspaceConfigSchema.parse(
        parseJsoncObject(readFileSync(configPath, 'utf8'))
      );
      const config = WorkspaceConfigSchema.parse({
        ...priorConfig,
        schemaVersion: 1,
        requiredFeatures: [
          ...new Set([...(priorConfig.requiredFeatures ?? []), WORKSPACE_RESOURCE_POLICY_FEATURE]),
        ],
        workspace: {
          ...priorConfig.workspace,
          name: 'Current restricted Workspace',
          policy: { mediation: policy },
        },
      });
      const configBytes = Buffer.from(
        `// Current post-capture policy: 🌍\r\n${JSON.stringify(config, null, 2)}\r\n`,
        'utf8'
      );
      writeFileSync(configPath, configBytes);
      const capturedCatalog = readWorkspaceResourceCatalog(f.dataRoot, workspaceId);
      const currentCatalog = {
        ...capturedCatalog,
        revision: capturedCatalog.revision + 1,
        recoveryNote: 'Current post-capture catalog',
        mcp: { ...capturedCatalog.mcp, recoveryNote: 'Retained current annotation' },
      };
      publishWorkspaceResourceCatalog({
        dataRoot: f.dataRoot,
        workspaceId,
        expectedRevision: capturedCatalog.revision,
        catalog: currentCatalog,
      });
      const catalogPath = join(f.dataRoot, 'workspaces', workspaceId, 'catalog/catalog.json');
      const catalogBytes = readFileSync(catalogPath);
      await archiveRestorePredecessor(f, currentOwner);
      const selected = workspaceDbPath(f.dataRoot, workspaceId);
      const predecessor = readFileSync(selected);
      const current = Object.fromEntries(
        ['workspace_registry', 'workspace_members', 'openkit_access_tokens'].map((table) => [
          table,
          rows(coreDbPath(f.dataRoot), table),
        ])
      );
      const safety = rows(workspaceDbPath(f.dataRoot, workspaceId), 'evidence_bundles');
      const output: string[] = [];
      if (backupOwner === 'old-owner') {
        await expect(runCli(f.argv, (line) => output.push(line), f)).rejects.toMatchObject({
          code: 'safety-unproved',
          message: expect.stringMatching(/previous Workspace owner/i),
        });
        expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(selected);
        expect(readFileSync(selected)).toEqual(predecessor);
        for (const [table, expected] of Object.entries(current))
          expect(rows(coreDbPath(f.dataRoot), table)).toEqual(expected);
        expect(output).toEqual([]);
      } else {
        const original = current.workspace_registry as Record<string, unknown>[];
        const report = await runCli(f.argv, (line) => output.push(line), f);
        expect(report).toMatchObject({
          command: 'restore',
          disposition: 'restored',
          workspaceId,
          restrictedRecovery: false,
          capture: {
            backupId: f.manifest.backupId,
            sourceDeploymentId: f.manifest.sourceDeploymentId,
          },
        });
        expect(workspaceDbPath(f.dataRoot, workspaceId)).not.toBe(selected);
        const registryNow = rows(coreDbPath(f.dataRoot), 'workspace_registry') as Record<
          string,
          unknown
        >[];
        expect(registryNow).toEqual(
          original.map((row) =>
            row.workspace_id === workspaceId
              ? {
                  ...row,
                  lifecycle_state: 'active',
                  active_db_generation: 2,
                  revision: Number(row.revision) + 2,
                  updated_at: expect.any(String),
                }
              : row
          )
        );
        for (const table of ['workspace_members', 'openkit_access_tokens'])
          expect(rows(coreDbPath(f.dataRoot), table)).toEqual(current[table]);
        expect(output.map((line) => JSON.parse(line))).toEqual([report]);
      }
      expect(rows(workspaceDbPath(f.dataRoot, workspaceId), 'evidence_bundles')).toEqual(safety);
      expect(readFileSync(configPath)).toEqual(configBytes);
      expect(
        WorkspaceConfigSchema.parse(parseJsoncObject(readFileSync(configPath, 'utf8'))).workspace
          .policy?.mediation
      ).toEqual(policy);
      expect(readWorkspaceResourceCatalog(f.dataRoot, workspaceId)).toEqual(currentCatalog);
      expect(readFileSync(catalogPath)).toEqual(catalogBytes);
      expect(rows(coreDbPath(f.dataRoot), 'openkit_access_tokens')).toContainEqual(
        expect.objectContaining({ token_id: f.credential.tokenId, status: 'revoked' })
      );
      expect(output.join('')).not.toContain(f.root);
      if (backupOwner === 'old-owner') {
        const coreDb = openCoreDb(f.dataRoot);
        try {
          await unarchiveWorkspace(
            { coreDb, workspaceId, store: f.store },
            { kind: 'user', userId: currentOwner }
          );
          expect(readWorkspaceLifecycle(coreDb.sqlite, workspaceId)).toMatchObject({
            state: 'active',
            ownerId: currentOwner,
            generation: 1,
          });
        } finally {
          coreDb.sqlite.close();
        }
      }
    },
    120_000
  );

  it('restores a verified Workspace from an Archived predecessor with a relative CLI data root', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    const relativeRoot = relative(process.cwd(), f.dataRoot);
    const argv = f.argv.map((value) => (value === f.dataRoot ? relativeRoot : value));
    await expect(runCli(argv, () => {}, f)).resolves.toMatchObject({
      command: 'restore',
      disposition: 'restored',
      workspaceId,
    });
    expect(workspaceDbPath(f.dataRoot, workspaceId)).not.toBe(predecessor);
  });

  it.each(['relative', 'absolute', 'unreadable NanoHost'] as const)(
    'uses stopped runtime evidence for a pure cancelled checkpoint through the CLI: %s',
    async (mode) => {
      const f = await fixture();
      const thread = await f.store.createThread(workspaceId, 'Cancelled before admission');
      const identity = { workspaceId, threadId: thread.id, turnId: allocateEntityId('tu') };
      const requestId = randomUUID();
      const queueEntryId = `restore-maintenance-${requestId}`;
      const core = openCoreDb(f.dataRoot);
      const selectedDb = openWorkspaceDb(f.dataRoot, workspaceId);
      try {
        createSchedulerAdmissionEntry(core, {
          ...identity,
          backendId: 'nanohost',
          queueEntryId,
          requestId,
          requestedAgentId: 'agent_codex_host',
          triggerActor: { kind: 'user', id: f.ownerId },
          inputRef: schedulerFixtureInput(
            workspaceId,
            identity.turnId,
            'Cancelled before Turn publication.'
          ),
        });
        cancelSchedulerAdmissionEntry(core, { queueEntryId, workspaceId });
        await openTestNativeWorkspace(selectedDb);
        await upsertWorkerCheckpoint(selectedDb, {
          ...identity,
          requestId,
          requestInputHash: `sha256:${requestId}`,
          stage: 'failed',
          stopReason: 'error',
          workerSessionId: null,
          goalId: null,
          taskId: null,
          iteration: 0,
          contextDigest: null,
        });
        expect(
          await getControlStoreWorkerClient().provisionServerOwner(
            f.dataRoot,
            serverWorkStorageDescriptor
          )
        ).toEqual({
          state: 'ready',
          owner: 'server-work',
        });
      } finally {
        await shutdownControlStoreWorkerClient();
        selectedDb.sqlite.close();
        core.sqlite.close();
      }
      const stoppedProof = await cleanCancelledAdmissionTaskCheckpoints({
        apply: false,
        dataRoot: f.dataRoot,
        backupRoot: join(f.root, 'dry-checkpoints'),
        checkpoints: [identity],
      });
      expect(stoppedProof.rows).toMatchObject([
        { ...identity, decision: 'removable', reason: 'cancelled-admission' },
      ]);
      expect(stoppedProof.removedCount).toBe(0);

      const bundleRoot = join(f.root, 'capture-from-owner');
      await createWorkspaceBackup({
        ...WORKSPACE_BACKUP_POLICY,
        workspaceId,
        backupId: allocateEntityId('wsbak'),
        purpose: 'backup',
        expectedSourceDeploymentId: f.manifest.sourceDeploymentId,
        expectedRelease: f.manifest.release,
        source: { kind: 'stopped-data-root', dataRoot: f.dataRoot },
        stagingParent: f.root,
        bundleRoot,
        admission: new FileStorageAdmission(f.dataRoot, () => 0n),
      });
      await archiveRestorePredecessor(f);
      const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
      const checkpoints = rows(predecessor, 'worker_turn_checkpoints');
      expect(checkpoints).toHaveLength(1);
      expect(
        (
          await getControlStoreWorkerClient().readNanoHostSnapshot(
            f.dataRoot,
            'nanohost.available',
            []
          )
        ).state
      ).toBe('unavailable');
      const dataRoot = mode === 'relative' ? relative(process.cwd(), f.dataRoot) : f.dataRoot;
      const argv = f.argv.map((value) =>
        value === f.dataRoot ? dataRoot : value === f.bundleRoot ? bundleRoot : value
      );
      if (mode === 'unreadable NanoHost') {
        renameSync(
          serverStoragePath(f.dataRoot, 'nanohost'),
          join(f.root, 'unavailable-nanohost.sqlite')
        );
        await refuses(f, 'safety-unproved', argv);
        expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
        expect(
          rows(coreDbPath(f.dataRoot), 'workspace_registry').find(
            (row) => row.workspace_id === workspaceId
          )
        ).toMatchObject({ lifecycle_state: 'archived' });
        expect(rows(predecessor, 'worker_turn_checkpoints')).toEqual(checkpoints);
        return;
      }
      await expect(runCli(argv, () => {}, f)).resolves.toMatchObject({
        command: 'restore',
        disposition: 'restored',
        workspaceId,
      });
      const successor = workspaceDbPath(f.dataRoot, workspaceId);
      expect(successor).not.toBe(predecessor);
      expect(rows(successor, 'worker_turn_checkpoints')).toEqual(checkpoints);
    },
    120_000
  );

  it('WM 377: a verified bundle from another deployment refuses deployment-mismatch before replacement', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    f.writeManifest({ ...f.manifest, sourceDeploymentId: allocateEntityId('dep') });
    const before = rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_workspaces');
    await refuses(f, 'deployment-mismatch');
    expect(rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_workspaces')).toEqual(before);
  }, 120_000);

  it('WM 381, 385, 389: lost safety without acknowledgement stays quarantined and creates no replacement', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const original = workspaceDbPath(f.dataRoot, workspaceId);
    rmSync(original);
    const tuple = rows(coreDbPath(f.dataRoot), 'workspace_registry');
    await refuses(f, 'recovery-required');
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(original);
    expect(existsSync(original)).toBe(false);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(tuple);
    const core = openCoreDb(f.dataRoot);
    try {
      expect(readRecoveryExecution(core, f.requestId)).toBeUndefined();
    } finally {
      core.sqlite.close();
    }
    await expect(
      runCli(
        [
          'inspect',
          '--data-root',
          f.dataRoot,
          '--workspace-id',
          workspaceId,
          '--request-id',
          f.requestId,
        ],
        () => {},
        f
      )
    ).rejects.toMatchObject({ code: 'recovery-required' });
  }, 120_000);

  it('WM 385–387: acknowledgement cannot overwrite a missing Archived predecessor', async () => {
    const f = await fixture(true);
    const core = openCoreDb(f.dataRoot);
    const instant = new Date().toISOString();
    const schedules = new AutomationStore(core, () => instant);
    const schedule = await schedules.createAutomation(f.ownerId, {
      name: 'Current automation',
      workspaceId,
      threadId: DEMO_THREAD_ID,
      intervalSeconds: 60,
      prompt: 'Must not run after restricted recovery',
    });
    await schedules.updateAutomation(f.ownerId, schedule.id, {
      expectedRevision: 1,
      status: 'paused',
    });
    core.sqlite.close();
    const argv = [...f.argv, '--acknowledge-lost-safety'];
    await expectArchiveFirst(f, argv);
    expect(f.channelTurnId).toBeDefined();
    await f.store.completeTurn(f.channelTurnId!, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    rmSync(predecessor);
    const backup = inventoryRegularFiles(f.bundleRoot);
    const retained = ['workspace_registry', 'idempotency_requests', 'audit_events'];
    const tuple = () => retained.map((table) => rows(coreDbPath(f.dataRoot), table));
    const before = tuple();
    await expect(runCli(argv, () => {}, f)).rejects.toMatchObject({ code: 'recovery-required' });
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
    expect(existsSync(predecessor)).toBe(false);
    expect(inventoryRegularFiles(f.bundleRoot)).toEqual(backup);
    expect(tuple()).toEqual(before);
    expect(await f.inspectChannel()).toMatchObject({ status: 'unavailable' });
  }, 120_000);

  it('WM 389 / exact-command restart: committed restore wins before rereading a subsequently damaged bundle', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const first = runCli(f.argv, () => {}, f);
    await expect(first).resolves.toMatchObject({ disposition: 'restored', workspaceId });
    const committed = await first;
    writeFileSync(join(f.bundleRoot, 'manifest.json'), 'AFTER-COMMIT-DAMAGE');
    const before = rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_workspaces');
    await expect(runCli(f.argv, () => {}, f)).resolves.toEqual(committed);
    expect(rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_workspaces')).toEqual(before);
    // A1: a damaged manifest must never bypass restore command identity when flags change.
    await refuses(f, 'request-conflict', [...f.argv, '--acknowledge-lost-safety']);
    expect(rows(workspaceDbPath(f.dataRoot, workspaceId), 'control_workspaces')).toEqual(before);
  }, 120_000);

  it('WM 389 / command identity: damaged manifest refuses restore replay of a move-in receipt', async () => {
    const f = await fixture();
    const targetRoot = join(f.root, 'move-in-target');
    const targetCore = createTestCoreDb(targetRoot);
    let targetOwnerId: string;
    try {
      ensureLocalUser(targetCore);
      targetOwnerId = createPlacementTestAccount(targetCore).userId;
      await openAdmittedTestNanoHost(targetCore);
    } finally {
      await shutdownControlStoreWorkerClient();
      targetCore.sqlite.close();
    }
    f.writeManifest({ ...f.manifest, purpose: 'move' });
    await expect(
      runCli(
        [
          'move-in',
          '--data-root',
          targetRoot,
          '--bundle-root',
          f.bundleRoot,
          '--request-id',
          f.requestId,
          '--target-owner-id',
          targetOwnerId,
        ],
        () => {},
        f
      )
    ).resolves.toMatchObject({ command: 'move-in', disposition: 'imported', workspaceId });
    writeFileSync(join(f.bundleRoot, 'manifest.json'), 'AFTER-MOVE-IN-DAMAGE');
    await refuses(f, 'request-conflict', [
      'restore',
      '--data-root',
      targetRoot,
      '--workspace-id',
      workspaceId,
      '--bundle-root',
      f.bundleRoot,
      '--request-id',
      f.requestId,
    ]);
  }, 120_000);

  it('WM 389 / command identity: MOVE W3 rollback conflicts with stopped restore across readable and damaged manifests and refuses W1 signing', async () => {
    const { f, input, targetRoot } = await freshMove();
    const manifestDigest = sha(readFileSync(join(f.bundleRoot, 'manifest.json')));
    const expectedMoveHash = moveInRequestHash({
      workspaceId,
      backupId: f.manifest.backupId,
      manifestDigest,
      targetOwnerId: input.targetOwnerId,
      memberMappings: input.memberMappings,
    });
    const db = openCoreDb(targetRoot);
    try {
      db.sqlite.exec(`CREATE TRIGGER reject_move_w1 BEFORE UPDATE OF lifecycle_state ON workspace_registry
        WHEN OLD.lifecycle_state = 'restoring' AND NEW.lifecycle_state = 'active'
        BEGIN SELECT RAISE(ABORT, 'fixture refuses move publication'); END`);
    } finally {
      db.sqlite.close();
    }
    await expect(moveInWorkspaceBackup(input)).rejects.toThrow();
    const target = openCoreDb(targetRoot);
    try {
      const storedHash = target.sqlite
        .prepare(
          "SELECT input_hash FROM idempotency_requests WHERE request_key = ? AND response_kind = 'storage-receipt'"
        )
        .pluck()
        .get(JSON.stringify(['workspace.backup-restore', workspaceId, input.requestId]));
      expect(storedHash).toBe(expectedMoveHash);
      const raw = readWorkspaceLifecycleReceipt(
        { coreDb: target, workspaceId },
        'workspace.backup-restore',
        input.requestId,
        expectedMoveHash
      );
      expect(JSON.parse(raw!)).toMatchObject({ refusal: 'recovery-required' });
    } finally {
      target.sqlite.close();
    }
    // Exact MOVE replay still replays its committed W3 refusal.
    await expect(moveInWorkspaceBackup(input)).rejects.toMatchObject({
      code: 'recovery-required',
    });
    const argv = [
      'restore',
      '--data-root',
      targetRoot,
      '--workspace-id',
      workspaceId,
      '--bundle-root',
      f.bundleRoot,
      '--request-id',
      input.requestId,
    ];
    await refuses(f, 'request-conflict', argv);
    writeFileSync(join(f.bundleRoot, 'manifest.json'), 'AFTER-ROLLBACK-DAMAGE');
    await refuses(f, 'request-conflict', argv);
    // Signing a W1 receipt for a W3 rollback must conflict rather than replay the W3 refusal.
    const { privateKey } = generateKeyPairSync('ed25519');
    const signingKey = Buffer.from(privateKey.export({ format: 'pem', type: 'pkcs8' }));
    await expect(
      readSignedMoveW1Receipt(
        targetRoot,
        workspaceId,
        input.requestId,
        signingKey,
        expectedMoveHash
      )
    ).rejects.toMatchObject({ code: 'request-conflict' });
  }, 120_000);

  it('WM 389 / command identity: MOVE W1 signing requires a matching input hash with no optional bypass', async () => {
    const { f, input, targetRoot } = await freshMove();
    const imported = await moveInWorkspaceBackup(input);
    expect(imported).toMatchObject({ command: 'move-in', disposition: 'imported', workspaceId });
    const expectedMoveHash = moveInRequestHash({
      workspaceId,
      backupId: imported.capture!.backupId,
      manifestDigest: imported.capture!.manifestDigest,
      targetOwnerId: input.targetOwnerId,
      memberMappings: input.memberMappings,
    });
    const { privateKey } = generateKeyPairSync('ed25519');
    const signingKey = Buffer.from(privateKey.export({ format: 'pem', type: 'pkcs8' }));
    await expect(
      readSignedMoveW1Receipt(
        targetRoot,
        workspaceId,
        input.requestId,
        signingKey,
        expectedMoveHash
      )
    ).resolves.toMatchObject({
      requestId: input.requestId,
      workspaceId,
      manifestDigest: imported.capture!.manifestDigest,
      generation: 1,
    });
    const restoreHash = restoreRequestHash({
      workspaceId,
      backupId: imported.capture!.backupId,
      acknowledgeLostSafety: false,
    });
    // Caller-supplied mismatched or missing digest must conflict without signing.
    await expect(
      readSignedMoveW1Receipt(targetRoot, workspaceId, input.requestId, signingKey, restoreHash)
    ).rejects.toMatchObject({ code: 'request-conflict' });
    await expect(
      readSignedMoveW1Receipt(
        targetRoot,
        workspaceId,
        input.requestId,
        signingKey,
        undefined as unknown as string
      )
    ).rejects.toMatchObject({ code: 'request-conflict' });
    await expect(
      readSignedMoveW1Receipt(targetRoot, workspaceId, input.requestId, signingKey, 'not-a-digest')
    ).rejects.toMatchObject({ code: 'request-conflict' });
    // Selection-only admission finish replays the exact committed workspace+request and refuses another workspace.
    await expect(
      runCli(
        [
          'finish',
          '--data-root',
          targetRoot,
          '--workspace-id',
          workspaceId,
          '--request-id',
          input.requestId,
        ],
        () => {},
        f
      )
    ).resolves.toMatchObject({ command: 'finish', disposition: 'imported', workspaceId });
    await refuses(f, 'recovery-required', [
      'finish',
      '--data-root',
      targetRoot,
      '--workspace-id',
      allocateEntityId('ws'),
      '--request-id',
      input.requestId,
    ]);
  }, 120_000);

  it('WM 389 / shared lifecycle-delete key: ordinary workspace.delete refuses to replay a MOVE-out retirement receipt', async () => {
    const { f, input, targetRoot } = await freshMove();
    await archiveRestorePredecessor(f);
    const beforeSource = openCoreDb(f.dataRoot);
    let archivedRevision: number;
    try {
      archivedRevision = readWorkspaceLifecycle(beforeSource.sqlite, workspaceId)!.revision;
    } finally {
      beforeSource.sqlite.close();
    }
    const bundleRoot = join(f.root, 'offline-move-shared-delete');
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const secretPath = join(f.root, 'shared-delete-private.pem');
    const keyPath = join(f.root, 'shared-delete-public.pem');
    const receiptPath = join(f.root, 'shared-delete-receipt.json');
    writeFileSync(secretPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
    writeFileSync(keyPath, publicKey.export({ format: 'pem', type: 'spki' }));
    const backupId = allocateEntityId('wsbak');
    await expect(
      runCli(
        [
          'capture',
          '--source-data-root',
          f.dataRoot,
          '--workspace-id',
          workspaceId,
          '--expected-source-deployment-id',
          f.manifest.sourceDeploymentId,
          '--bundle-root',
          bundleRoot,
          '--backup-id',
          backupId,
          '--purpose',
          'move',
        ],
        () => {},
        f
      )
    ).resolves.toMatchObject({ disposition: 'prepared' });
    const finish = [
      'finish',
      '--data-root',
      f.dataRoot,
      '--workspace-id',
      workspaceId,
      '--backup-id',
      backupId,
    ];
    await expect(
      runCli(
        [
          ...finish,
          '--target-deployment-id',
          readDataRootLayoutMarker(targetRoot).deploymentId,
          '--target-request-id',
          input.requestId,
          '--target-public-key',
          keyPath,
        ],
        () => {},
        f
      )
    ).resolves.toMatchObject({ disposition: 'sealed' });
    const target = await runCli(
      [
        'move-in',
        '--data-root',
        targetRoot,
        '--bundle-root',
        bundleRoot,
        '--request-id',
        input.requestId,
        '--target-owner-id',
        input.targetOwnerId,
        '--receipt-signing-key',
        secretPath,
      ],
      () => {},
      f
    );
    const receipt = target.targetW1Receipt!;
    writeFileSync(receiptPath, JSON.stringify(receipt));
    const retired = await runCli([...finish, '--target-w1-receipt', receiptPath], () => {}, f);
    expect(retired.disposition).toBe('moved-out');
    // Ordinary workspace.delete sharing the same revision and requestId must conflict, not replay MOVE-out.
    const source = openCoreDb(f.dataRoot);
    try {
      await expect(
        deleteWorkspaceGeneration(
          {
            coreDb: source,
            workspaceId,
            store: f.store,
            deletion: {
              admission: new FileStorageAdmission(f.dataRoot, () => 0n),
              release: f.manifest.release,
            },
          },
          { kind: 'user', userId: f.ownerId },
          archivedRevision,
          receipt.requestId
        )
      ).rejects.toMatchObject({ code: 'idempotency_key_conflict' });
    } finally {
      source.sqlite.close();
    }
  }, 120_000);

  it('WM 389 / command identity: changed backup under the same request refuses request-conflict', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'restored' });
    f.writeManifest({ ...f.manifest, backupId: allocateEntityId('wsbak') });
    await refuses(f, 'request-conflict');
  }, 120_000);

  it.each(['releaseTag', 'sourceCommit'] as const)(
    'WM 356, 379: a different installed %s refuses release-mismatch',
    async (field) => {
      const f = await fixture();
      await archiveRestorePredecessor(f);
      writeFileSync(
        f.releaseIdentityPath,
        JSON.stringify({
          ...release,
          [field]: field === 'releaseTag' ? 'v0.1.0-rc.12' : '2'.repeat(40),
        })
      );
      await refuses(f, 'release-mismatch');
    },
    120_000
  );
});
