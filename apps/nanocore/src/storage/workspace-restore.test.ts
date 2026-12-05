// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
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
import { type Worker as NativeWorker, Worker } from 'node:worker_threads';
import { WORKSPACE_RESOURCE_POLICY_FEATURE, WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import * as storageFiles from '@openkit/storage';
import { copyFileForCut } from '@openkit/storage';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createOpenKitAccessTokenRecord,
  revokeOpenKitAccessTokenRecord,
} from '../auth/access-token-store.js';
import { requireAdministratorOperation } from '../auth/operation-authorizer.js';
import { acquireDataRootLock } from '../bootstrap/lock.js';
import { isScopeAdmitted, refuseScope, scopeAdmissionFailures } from '../bootstrap/readiness.js';
import { restoreWorkspaceRecoveryAdmission } from '../bootstrap/workspace-recovery.js';
import { finishCapabilityCall, startCapabilityCall } from '../capability/usage-ledger.js';
import {
  publishWorkspaceResourceCatalog,
  readWorkspaceResourceCatalog,
} from '../catalog/resource-catalog.js';
import { createCommunicationChannelServices } from '../channel-services.js';
import * as discordOwner from '../channels/discord-owner.js';
import { parseJsoncObject } from '../config/jsonc.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import {
  compactWorkspaceEvidenceBundles,
  recordWorkspaceEvidenceBundle,
} from '../evidence-bundles.js';
import { AutomationStore } from '../lib/automation-store.js';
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
import {
  recoveryJournalFact,
  replaceRecoveryJournalProof,
} from '../test-support/recovery-journal.js';
import { managedThreadPolicy } from '../test-support/resource-policy.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { readTestWorkspaceNotebookSelection } from '../test-support/workspace-notebook.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import {
  beginWorkspaceDeletion,
  completeWorkspaceDeletion,
  getWorkspaceRegistryLifecycleFact,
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
import {
  inventoryRegularFiles,
  verifyDataRootBackupManifest,
  writeHotDataRootBackup,
} from './data-root-backup.js';
import {
  openCoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  readWorkspaceLifecycle,
  serverStoragePath,
} from './db.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  workspaceDbPath,
  workspaceRestoreStagePath,
} from './fs-layout.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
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
  unarchiveWorkspace,
} from './workspace-lifecycle.js';
import { inspectWorkspaceRecoveryAtCore } from './workspace-move.js';
import {
  runWorkspaceRecoveryCli,
  type WorkspaceRecoveryCliReport,
} from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import {
  bindWorkspaceRecoveryNativeOwner,
  openRecoveryDatabase,
  readRecoveryExecution,
  resumeWorkspaceRecoveryOwner,
} from './workspace-recovery-journal.js';
import { ControlRecoveryTargetRegistrationResultSchema } from './workspace-recovery-target-codecs.js';
import {
  abandonWorkspaceRecoveryAtCore,
  activateWorkspaceRecoveryAtCore,
  admitWorkspaceBackup,
  admitWorkspaceBackupAtCore,
  finishWorkspaceRecoveryAtCore,
} from './workspace-restore.js';

/** Passive Q05 observation keeps the real SQLite constructor, native SQL and replies. */
const recoveryInspectionObservation = vi.hoisted(() => ({
  beforeConstruct: undefined as ((path: unknown) => Q05InputBinding | undefined) | undefined,
  onConstruct: undefined as
    | ((sqlite: Database.Database, before: Q05InputBinding | undefined) => void)
    | undefined,
}));

// A transparent constructor observer, not a SQLite double. Prototype method
// observation below also sees actual connections obtained through CommonJS.
vi.mock('better-sqlite3', async (load) => {
  const actual = await load<{ default: typeof Database }>();
  return {
    ...actual,
    default: new Proxy(actual.default, {
      construct(target, args, newTarget) {
        const before = recoveryInspectionObservation.beforeConstruct?.(args[0]);
        const sqlite = Reflect.construct(target, args, newTarget);
        recoveryInspectionObservation.onConstruct?.(sqlite, before);
        return sqlite;
      },
    }),
  };
});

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
        this.postMessage = (message, ...args) => {
          if (
            message.operation === 'write' &&
            message.database === `core:${selected.corePath}` &&
            message.statements?.some(({ parameters }: { parameters?: unknown[] }) =>
              parameters?.includes(selected.requestId)
            )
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
const readmissionCleanups: (() => void)[] = [];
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
  for (const cleanup of readmissionCleanups.splice(0).reverse()) cleanup();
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
async function fixture(channelHistory = false, unfinished = false, longPage = false) {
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
  core.sqlite.close();
  const db = openWorkspaceDb(dataRoot, workspaceId);
  try {
    recordWorkspaceEvidenceBundle(db, {
      id: 'evb_expiring',
      workspaceId,
      threadId: null,
      goalId: null,
      turnId: null,
      agentSessionId: null,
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

const legacyPlacementRefusal = {
  code: 'recovery-required',
  message: expect.stringContaining('openkit-restore workspace abandon'),
};

/** Runs the exact private preparation owner without granting whole-tree publication. */
async function prepareLegacyRestore(f: Awaited<ReturnType<typeof fixture>>) {
  await shutdownControlStoreWorkerClient();
  const core = openCoreDb(f.dataRoot);
  const lock = acquireDataRootLock(f.dataRoot, { bootId: randomUUID() });
  const freeze = getControlStoreWorkerClient().tryFreezeWorkspace(
    f.dataRoot,
    workspaceId,
    () => []
  );
  try {
    if (freeze.status !== 'frozen') throw new Error('Expected the private preparation freeze.');
    return await admitWorkspaceBackupAtCore(
      {
        core,
        actor: { kind: 'local', userId: f.ownerId },
        fileAdmission: new FileStorageAdmission(f.dataRoot, () => 128n * 1024n * 1024n),
        native: { freeze },
      },
      {
        command: 'restore',
        dataRoot: f.dataRoot,
        bundleRoot: f.bundleRoot,
        workspaceId,
        requestId: f.requestId,
        acknowledgeLostSafety: false,
        expectedRelease: f.manifest.release,
      }
    );
  } finally {
    if (freeze.status === 'frozen') freeze.release();
    await shutdownControlStoreWorkerClient();
    core.sqlite.close();
    lock.release();
  }
}

/** Reopens a privately prepared legacy recovery with stale live read models. */
async function readmissionFixture() {
  const f = await fixture();
  const sibling = await f.store.createWorkspace('Readmission healthy sibling');
  const registry = openCoreDb(f.dataRoot);
  try {
    recordWorkspaceOwnerMembership({
      coreDb: registry,
      workspaceId: sibling.id,
      ownerUserId: f.ownerId,
    });
  } finally {
    registry.sqlite.close();
  }
  const staleThread = await f.store.createThread(workspaceId, 'Newer than the restored snapshot');
  const runtimeConfigManager = createRuntimeConfigManager({ dataRoot: f.dataRoot });
  const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
  const config = parseJsoncObject(readFileSync(configPath, 'utf8'), configPath);
  writeFileSync(
    configPath,
    JSON.stringify({
      ...config,
      workspace: {
        ...(config.workspace as Record<string, unknown>),
        name: 'Current recovered configuration',
      },
    })
  );
  await shutdownControlStoreWorkerClient();
  await expect(prepareLegacyRestore(f)).rejects.toMatchObject(legacyPlacementRefusal);
  const core = openCoreDb(f.dataRoot);
  readmissionCleanups.push(() => core.sqlite.close());
  await openAdmittedTestNanoHost(core);
  const lock = acquireDataRootLock(f.dataRoot, { bootId: randomUUID() });
  readmissionCleanups.push(() => lock.release());
  restoreWorkspaceRecoveryAdmission(core);
  const prepared = readRecoveryExecution(core, f.requestId)!;
  expect(prepared.state).toBe('prepared');
  const freeze = resumeWorkspaceRecoveryOwner(core, prepared, () => []);
  if (freeze.status !== 'frozen') throw new Error('Expected the boot-restored recovery freeze.');
  readmissionCleanups.push(() => freeze.release());
  const owner = {
    core,
    actor: { kind: 'local' as const, userId: ensureLocalUser(core) },
    fileAdmission: new FileStorageAdmission(f.dataRoot, () => 128n * 1024n * 1024n),
    native: { freeze },
  };
  const activation = {
    requestId: f.requestId,
    store: f.store,
    runtimeConfigManager,
    currentAuthority: () => {},
  };
  return {
    ...f,
    sibling,
    staleThread,
    runtimeConfigManager,
    configPath,
    freeze,
    owner,
    activation,
  };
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

describe('D0-2 same-deployment restore', () => {
  it('restores long Knowledge paths through the existing Notebook and backup readers', async () => {
    const f = await fixture(false, false, true);
    const path = `${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(60)}/${'d'.repeat(50)}.md`;
    const original = readTestWorkspaceNotebookSelection(f.dataRoot, workspaceId);
    const content = original.notebook.readRevision(original.head.notebookCommit).files[path];
    expect(content).toContain('Portable long page.');
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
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
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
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
    const writer = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
      try {
        return await write(...args);
      } catch (error) {
        if (args[1].some(({ parameters }) => parameters?.includes(f.requestId)))
          nativeFailure = error;
        throw error;
      }
    });
    const tuple = () =>
      Object.fromEntries(
        [
          'workspace_registry',
          'workspace_members',
          'recurring_schedules',
          'recurring_occurrences',
          'recurring_expired_ranges',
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
      expect(await command).toMatchObject({ error: { code: 'recovery-required' } });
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
      expect(tuple()).toEqual(committed);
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
      const writes = vi.spyOn(client, 'write').mockImplementation(async (...args) => {
        if (!args[1].some(({ parameters }) => parameters?.includes(f.requestId)))
          return write(...args);
        const resume = await client.pauseForDataRootBackup(args[0]);
        const pending = write(...args);
        queued.resolve(resume);
        return pending;
      });
      const posts = vi.spyOn(Worker.prototype, 'postMessage');
      const postedW1 = () =>
        posts.mock.calls.filter(
          ([message]) =>
            message.operation === 'write' &&
            message.statements?.some(({ parameters }: { parameters?: unknown[] }) =>
              parameters?.includes(f.requestId)
            )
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

  it.each(['credential-revoked', 'freeze-released', 'registry-deleted'] as const)(
    'refuses retired placement and keeps the original private proof after %s',
    async (fault) => {
      const f = await readmissionFixture();
      const core = f.owner.core;
      const token = createOpenKitAccessTokenRecord(core, {
        ownerUserId: f.ownerId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const actor = {
        kind: 'token' as const,
        userId: token.record.ownerUserId,
        tokenId: token.tokenId,
        tokenScope: token.record.scope,
        tokenWorkspaceIds: token.record.workspaceIds,
      };
      const owner = {
        ...f.owner,
        actor,
        currentAuthority: () => requireAdministratorOperation(core, actor, 'api.call'),
      };
      owner.currentAuthority();
      const selected = {
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      const original = readRecoveryExecution(core, f.requestId)!;
      const candidate = inventoryRegularFiles(original.candidate_ref);
      const source = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
      const publication = vi.spyOn(getControlStoreWorkerClient(), 'recoveryTargetRegistration');
      try {
        await expect(finishWorkspaceRecoveryAtCore(owner, selected)).rejects.toMatchObject(
          legacyPlacementRefusal
        );
        if (fault === 'credential-revoked') revokeOpenKitAccessTokenRecord(core, token.tokenId);
        else if (fault === 'freeze-released') f.freeze.release();
        else retireLegacyRegistryFixture(core, f.ownerId);
        const before = rows(coreDbPath(f.dataRoot), 'workspace_registry');
        await expect(finishWorkspaceRecoveryAtCore(owner, selected)).rejects.toBeInstanceOf(Error);
        expect(publication).not.toHaveBeenCalled();
        expect(readRecoveryExecution(core, f.requestId)).toEqual(original);
        expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(before);
        expect(inventoryRegularFiles(original.candidate_ref)).toEqual(candidate);
        expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(source);
        expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      } finally {
        publication.mockRestore();
      }
    },
    120_000
  );

  it.each(['descriptive-extensions', 'unknown-core'] as const)(
    'preserves retained report compatibility for %s without legacy placement',
    async (shape) => {
      const f = await readmissionFixture();
      const retained = readRecoveryExecution(f.owner.core, f.requestId)!;
      expect(retained.state).toBe('prepared');
      expect(retained.proof.candidateDigest).toBeTypeOf('string');
      const rawProof = recoveryJournalFact(
        f.owner.core.sqlite,
        f.requestId,
        f.dataRoot
      )!.proof_json;
      const parent = verifyDataRootBackupManifest({
        backupRoot: join(dirname(f.dataRoot), 'parent'),
      }).manifest;
      const capture = {
        ...retained.proof.capture,
        futureCaptureDescription: { label: 'Original retained capture description' },
        coverage: {
          ...retained.proof.capture.coverage,
          futureCoverageDescription: { label: 'Original retained coverage description' },
        },
        source: {
          kind: 'data-root-backup' as const,
          dataRootBackupId: parent.id,
          consistency: parent.consistency,
          futureSourceDescription: { label: 'Original verified parent description' },
        },
      };
      const result = {
        ...retained.proof.result,
        capture,
        command:
          shape === 'unknown-core' ? 'unsupported-future-command' : retained.proof.result.command,
        futureReportDescription: { label: 'Original retained report description' },
      } as typeof retained.proof.result;
      const injected = { ...retained.proof, capture, result };
      // Retained-content fault/format specimen after genuine private preparation, following
      // the existing recovery-admission owner's corruption fixture. No authority changes.
      expect(recoveryJournalFact(f.owner.core.sqlite, f.requestId, f.dataRoot)!.proof_json).toBe(
        rawProof
      );
      const changed = replaceRecoveryJournalProof(
        f.owner.core.sqlite,
        f.requestId,
        f.dataRoot,
        injected
      );
      expect(changed.changes).toBe(1);
      const installed = readRecoveryExecution(f.owner.core, f.requestId)!;
      expect(installed.state).toBe(retained.state);
      expect(installed.revision).toBe(retained.revision);
      expect(installed.candidate_ref).toBe(retained.candidate_ref);
      // Setup guards read real retained content, independent of the later expected snapshot.
      expect(installed.proof.result.command).toBe(
        shape === 'unknown-core' ? 'unsupported-future-command' : retained.proof.result.command
      );
      const descriptions = {
        futureCaptureDescription: { label: 'Original retained capture description' },
        coverage: {
          futureCoverageDescription: { label: 'Original retained coverage description' },
        },
        source: {
          kind: 'data-root-backup',
          dataRootBackupId: parent.id,
          consistency: parent.consistency,
          futureSourceDescription: { label: 'Original verified parent description' },
        },
      };
      expect(installed.proof.capture).toMatchObject(descriptions);
      expect(installed.proof.result).toMatchObject({
        capture: descriptions,
        futureReportDescription: { label: 'Original retained report description' },
      });
      expect(installed.proof).toEqual(injected);
      const registrationResult = {
        ...installed.proof.result,
        disposition: 'restored',
        droppedSourceMemberIds: [],
        nextAction: 'none',
      };
      // This is the original native registration result codec. The retired placement
      // cannot be used to get to its retained-data decision.
      const decoded = ControlRecoveryTargetRegistrationResultSchema.safeParse(registrationResult);
      if (shape === 'unknown-core') expect(decoded.success).toBe(false);
      else expect(decoded).toEqual({ success: true, data: registrationResult });

      const corePath = coreDbPath(f.dataRoot);
      const tables = [
        'control_executions',
        'control_execution_steps',
        'workspace_registry',
        'workspace_members',
        'recurring_schedules',
        'recurring_occurrences',
        'recurring_expired_ranges',
        'scheduler_admission_entries',
        'scheduler_execution_attempts',
        'audit_events',
      ];
      const tuple = () => tables.map((table) => rows(corePath, table));
      const original = tuple();
      const canonical = join(f.dataRoot, 'workspaces', workspaceId);
      const placed = inventoryRegularFiles(canonical);
      const selected = {
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      f.owner.core.sqlite.pragma('query_only = ON');
      await expect(finishWorkspaceRecoveryAtCore(f.owner, selected)).rejects.toMatchObject(
        legacyPlacementRefusal
      );
      expect(tuple()).toEqual(original);
      expect(readRecoveryExecution(f.owner.core, f.requestId)).toEqual(installed);
      expect(inventoryRegularFiles(canonical)).toEqual(placed);
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
    },
    120_000
  );

  it('rolls restore pause history, queued and denied cancellation, Audit and result back together after late admission failure', async () => {
    let scheduleId = '';
    let queuedId = '';
    let deniedId = '';
    let cancelledId = '';
    let siblingQueueId = '';
    const f = await fixture();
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
        const instant = new Date(Date.now() - 30 * 60_000).toISOString();
        const schedules = new AutomationStore(core, () => instant);
        const schedule = await schedules.createAutomation(current.ownerId, {
          name: 'Current overdue definition',
          workspaceId,
          threadId: DEMO_THREAD_ID,
          intervalSeconds: 60,
          prompt: 'Restored work must stay interrupted.',
        });
        await schedules.updateAutomation(current.ownerId, schedule.id, {
          expectedRevision: 1,
          status: 'active',
          scheduledAt: instant,
        });
        scheduleId = schedule.id;
        const siblingThread = await current.store.createThread(siblingId, 'Current sibling queue');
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
    await archiveRestorePredecessor(f);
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
          'recurring_schedules',
          'recurring_occurrences',
          'recurring_expired_ranges',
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
        AND EXISTS (SELECT 1 FROM recurring_schedules WHERE workspace_id = NEW.response_id AND status = 'paused')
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
    expect({ ...failed, workspace_registry: before.workspace_registry }).toEqual(before);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', siblingWorkspace.id))).toEqual(
      sibling
    );
    expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(f.dataRoot, workspaceId)).toBe(
      true
    );
    await expect(f.store.createThread(workspaceId, 'Still archived')).rejects.toBeInstanceOf(Error);
    predecessorReader.sqlite.close();
    core.sqlite.exec('DROP TRIGGER restore_terminal_failure');
    core.sqlite.pragma('query_only = ON');
    const result = await runCli(f.argv, () => {}, f);
    expect(result).toMatchObject({ disposition: 'restored', workspaceId });
    const committed = tuple();
    expect(committed.recurring_schedules).toContainEqual(
      expect.objectContaining({
        id: scheduleId,
        status: 'paused',
        revision: 3,
        next_scheduled_at: null,
      })
    );
    expect(committed.recurring_occurrences!.length).toBeGreaterThan(
      before.recurring_occurrences!.length
    );
    expect(committed.recurring_expired_ranges!.length).toBeGreaterThan(
      before.recurring_expired_ranges!.length
    );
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

  it('keeps exact legacy placement refused on a query-only Main Core', async () => {
    const f = await fixture();
    await expect(prepareLegacyRestore(f)).rejects.toMatchObject(legacyPlacementRefusal);
    const core = openCoreDb(f.dataRoot);
    restoreWorkspaceRecoveryAdmission(core);
    const prepared = readRecoveryExecution(core, f.requestId)!;
    const freeze = resumeWorkspaceRecoveryOwner(core, prepared, () => []);
    try {
      if (freeze.status !== 'frozen') throw new Error('Expected the exact retained freeze.');
      expect(prepared).toMatchObject({
        state: 'prepared',
        proof: { result: { disposition: 'quarantined' } },
      });
      const physical = join(f.dataRoot, 'workspaces', workspaceId);
      const source = inventoryRegularFiles(physical);
      const candidate = inventoryRegularFiles(prepared.candidate_ref);
      const registry = rows(coreDbPath(f.dataRoot), 'workspace_registry');
      const members = rows(coreDbPath(f.dataRoot), 'workspace_members');
      const post = vi.spyOn(getControlStoreWorkerClient(), 'recoveryTargetRegistration');
      try {
        core.sqlite.pragma('query_only = ON');
        expect(() =>
          core.sqlite
            .prepare('UPDATE control_executions SET revision=revision WHERE work_id=?')
            .run(workspaceId)
        ).toThrow(/readonly/i);
        const selection = { kind: 'admission' as const, requestId: f.requestId };
        const selected = { dataRoot: f.dataRoot, workspaceId, selection };
        const owner = {
          core,
          native: { freeze },
          actor: { kind: 'local' as const, userId: f.ownerId },
        };
        for (let retry = 0; retry < 2; retry++) {
          await expect(finishWorkspaceRecoveryAtCore(owner, selected)).rejects.toMatchObject(
            legacyPlacementRefusal
          );
          expect(inspectWorkspaceRecoveryAtCore(core, selected)).toMatchObject({
            command: 'inspect',
            disposition: 'quarantined',
            selection,
            nextAction: 'abandon',
          });
          expect(readRecoveryExecution(core, f.requestId)).toEqual(prepared);
          expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(registry);
          expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual(members);
          expect(inventoryRegularFiles(physical)).toEqual(source);
          expect(inventoryRegularFiles(prepared.candidate_ref)).toEqual(candidate);
        }
        expect(post).not.toHaveBeenCalled();
      } finally {
        post.mockRestore();
      }
    } finally {
      if (freeze.status === 'frozen') freeze.release();
      core.sqlite.close();
    }
  }, 120_000);

  it('selected abandon closes an unsealed native candidate before terminal authority or byte retirement', async () => {
    const f = await fixture();
    const core = openCoreDb(f.dataRoot);
    readmissionCleanups.push(() => core.sqlite.close());
    const lock = acquireDataRootLock(f.dataRoot, { bootId: randomUUID() });
    readmissionCleanups.push(() => lock.release());
    const freeze = getControlStoreWorkerClient().tryFreezeWorkspace(
      f.dataRoot,
      workspaceId,
      () => []
    );
    if (freeze.status !== 'frozen') throw new Error('Expected the original target freeze.');
    readmissionCleanups.push(() => freeze.release());
    const owner = {
      core,
      actor: { kind: 'local' as const, userId: ensureLocalUser(core) },
      fileAdmission: new FileStorageAdmission(f.dataRoot, () => 128n * 1024n * 1024n),
      native: { freeze },
    };
    const client = getControlStoreWorkerClient();
    const preparationFailure = new Error('Interrupted candidate preparation.');
    const closeFailure = new Error('Candidate native close is unavailable.');
    let candidateDatabase = '';
    let refuseClose = true;
    let closed = false;
    const cleanup = vi.spyOn(client, 'recoveryCleanup').mockImplementationOnce(async (database) => {
      candidateDatabase = database;
      throw preparationFailure;
    });
    const actualClose = client.close.bind(client);
    const closing = vi.spyOn(client, 'close').mockImplementation(async (...args) => {
      if (args[0] !== candidateDatabase) return actualClose(...args);
      const owned = readRecoveryExecution(core, f.requestId)!;
      // Scoped Freeze requires actual writer exclusion before the first terminal Core effect.
      expect(owned.state).toBe('prepared');
      expect(existsSync(owned.candidate_ref)).toBe(true);
      if (refuseClose) throw closeFailure;
      await actualClose(...args);
      closed = true;
      expect(readRecoveryExecution(core, f.requestId)?.state).toBe('prepared');
      expect(existsSync(owned.candidate_ref)).toBe(true);
    });
    try {
      await expect(
        admitWorkspaceBackupAtCore(owner, {
          command: 'restore',
          dataRoot: f.dataRoot,
          bundleRoot: f.bundleRoot,
          workspaceId,
          requestId: f.requestId,
          acknowledgeLostSafety: false,
          expectedRelease: f.manifest.release,
        })
      ).rejects.toBe(closeFailure);
      await expect(cleanup.mock.results[0]!.value).rejects.toBe(preparationFailure);
      const prepared = readRecoveryExecution(core, f.requestId)!;
      expect(prepared.state).toBe('prepared');
      expect(prepared.proof.candidateDigest).toBeUndefined();
      expect(candidateDatabase).toBe(
        `workspace:${join(prepared.candidate_ref, 'db/workspace.sqlite')}`
      );
      const candidateBefore = inventoryRegularFiles(prepared.candidate_ref);
      const selected = {
        command: 'abandon' as const,
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      await expect(abandonWorkspaceRecoveryAtCore(owner, selected)).rejects.toThrow();
      expect(readRecoveryExecution(core, f.requestId)).toEqual(prepared);
      expect(inventoryRegularFiles(prepared.candidate_ref)).toEqual(candidateBefore);
      expect(closed).toBe(false);
      expect(
        getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, freeze)
      ).toBe(true);
      refuseClose = false;
      await expect(abandonWorkspaceRecoveryAtCore(owner, selected)).resolves.toMatchObject({
        disposition: 'abandoned',
      });
      expect(closed).toBe(true);
      expect(readRecoveryExecution(core, f.requestId)?.state).toBe('abandoned');
      expect(existsSync(prepared.candidate_ref)).toBe(false);
      // Native close can checkpoint SQLite; retained non-database content must stay exact.
      expect(
        inventoryRegularFiles(join(dirname(prepared.candidate_ref), 'abandoned')).filter(
          (entry) => !entry.path.startsWith('db/')
        )
      ).toEqual(candidateBefore.filter((entry) => !entry.path.startsWith('db/')));
    } finally {
      cleanup.mockRestore();
      closing.mockRestore();
    }
  }, 120_000);

  it.each(['before-retirement', 'after-retirement'] as const)(
    'readmission: selected abandon validates and reopens the preserved predecessor after %s',
    async (interruption) => {
      const f = await readmissionFixture();
      const prepared = readRecoveryExecution(f.owner.core, f.requestId)!;
      const candidate = existsSync(prepared.candidate_ref)
        ? prepared.candidate_ref
        : join(f.dataRoot, 'workspaces', workspaceId);
      const retainedCandidate = inventoryRegularFiles(candidate);
      const selected = {
        command: 'abandon' as const,
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      if (interruption === 'after-retirement') {
        const client = getControlStoreWorkerClient();
        const prepare = client.recoveryTargetPreparation.bind(client);
        let reached = false;
        const post = vi
          .spyOn(client, 'recoveryTargetPreparation')
          .mockImplementation(async (...args) => {
            if (args[1].kind === 'abandon-result') {
              reached = true;
              throw new Error('Stop after retiring the exact private candidate.');
            }
            return prepare(...args);
          });
        try {
          await expect(abandonWorkspaceRecoveryAtCore(f.owner, selected)).rejects.toThrow(
            'Stop after retiring the exact private candidate.'
          );
          expect(reached).toBe(true);
          expect(existsSync(prepared.candidate_ref)).toBe(false);
          expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
        } finally {
          post.mockRestore();
        }
      }
      const result = await abandonWorkspaceRecoveryAtCore(f.owner, selected);
      expect(result).toMatchObject({ disposition: 'abandoned', nextAction: 'none' });
      const abandoned = readRecoveryExecution(f.owner.core, f.requestId);
      expect(abandoned?.state).toBe('abandoned');
      // Target Admission requires retirement to preserve owned bytes, including retained holds.
      expect(inventoryRegularFiles(join(dirname(prepared.candidate_ref), 'abandoned'))).toEqual(
        retainedCandidate
      );
      await expect(
        finishWorkspaceRecoveryAtCore(f.owner, { ...selected, command: 'finish' })
      ).rejects.toBeInstanceOf(WorkspaceRecoveryError);
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      expect(() => f.store.getWorkspace(workspaceId)).toThrow();
      refuseScope(f.dataRoot, { scope: 'workspace', id: f.sibling.id, check: 'database' });
      const independent = scopeAdmissionFailures(f.dataRoot).filter(
        (failure) => failure.id !== workspaceId || failure.check !== 'recovery'
      );
      let checkedAuthority = false;
      expect(
        activateWorkspaceRecoveryAtCore(f.owner, {
          ...f.activation,
          currentAuthority: () => {
            checkedAuthority = true;
            expect(
              getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
            ).toBeNull();
            expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
          },
        })
      ).toEqual(result);
      expect(checkedAuthority).toBe(true);
      expect(readRecoveryExecution(f.owner.core, f.requestId)).toEqual(abandoned);
      expect(scopeAdmissionFailures(f.dataRoot)).toEqual(independent);
      // Same-Deployment Restore step 5 requires canonical authority, not the retired candidate.
      expect(f.store.getThread(workspaceId, f.staleThread.id)).toMatchObject({
        id: f.staleThread.id,
      });
      expect(
        f.runtimeConfigManager
          .current()
          .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace
          .name
      ).toBe('Current recovered configuration');
      f.freeze.release();
      await expect(f.store.createThread(workspaceId, 'Work after abandon')).resolves.toMatchObject({
        name: 'Work after abandon',
      });
    },
    120_000
  );

  it('readmission: an abandoned result cannot admit invalid predecessor Store or config', async () => {
    const f = await readmissionFixture();
    const result = await abandonWorkspaceRecoveryAtCore(f.owner, {
      command: 'abandon',
      dataRoot: f.dataRoot,
      workspaceId,
      selection: { kind: 'admission', requestId: f.requestId },
    });
    const assertClosed = () => {
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
      ).toBeNull();
      expect(() => f.store.getWorkspace(workspaceId)).toThrow();
    };
    // Same-Deployment Restore step 5 requires actual canonical Store validation after abandon.
    const native = new Database(workspaceDbPath(f.dataRoot, workspaceId), { fileMustExist: true });
    const retainedThread = native
      .prepare('SELECT record_json FROM control_threads WHERE id=?')
      .pluck()
      .get(f.staleThread.id) as string;
    try {
      native
        .prepare('UPDATE control_threads SET record_json=? WHERE id=?')
        .run('{}', f.staleThread.id);
      expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow();
      assertClosed();
    } finally {
      native
        .prepare('UPDATE control_threads SET record_json=? WHERE id=?')
        .run(retainedThread, f.staleThread.id);
      native.close();
    }
    const config = readFileSync(f.configPath);
    writeFileSync(f.configPath, '{ invalid predecessor config');
    expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow();
    assertClosed();
    writeFileSync(f.configPath, config);
    expect(activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toEqual(result);
    expect(f.store.getThread(workspaceId, f.staleThread.id).id).toBe(f.staleThread.id);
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
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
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
    await expect(runCli(argv, () => {}, f)).rejects.toBeInstanceOf(WorkspaceRecoveryError);
    expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(predecessor);
    expect(readFileSync(predecessor)).toEqual(bytes);
    expect(receipts()).toEqual(receipt);

    writeFileSync(portable, portableBytes);
    f.writeManifest();
    const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
    const config = readFileSync(configPath);
    writeFileSync(configPath, '{ invalid restored config');
    await expect(runCli(argv, () => {}, f)).rejects.toBeInstanceOf(WorkspaceRecoveryError);
    expect(readFileSync(configPath, 'utf8')).toBe('{ invalid restored config');
    writeFileSync(configPath, config);
    const after = registry().find((row) => row.workspace_id === workspaceId);
    expect(after).toMatchObject({ lifecycle_state: 'archived', active_db_generation: 2 });
    expect(readFileSync(predecessor)).toEqual(bytes);
    expect(receipts()).toEqual(receipt);
    await expect(
      f.store.createThread(workspaceId, 'Invalid candidate opened nothing')
    ).rejects.toBeInstanceOf(Error);
  }, 120_000);

  it('prepares an admitted frozen target under the existing root lock without publishing it', async () => {
    const f = await fixture();
    const freeze = getControlStoreWorkerClient().tryFreezeWorkspace(
      f.dataRoot,
      workspaceId,
      () => []
    );
    if (freeze.status !== 'frozen') throw new Error('Expected an admitted target freeze.');
    const core = openCoreDb(f.dataRoot);
    const lock = acquireDataRootLock(f.dataRoot, { bootId: randomUUID() });
    try {
      getControlStoreWorkerClient();
      let preparedCapacityChecks = 0;
      const owner = {
        core,
        actor: { kind: 'local' as const, userId: ensureLocalUser(core) },
        fileAdmission: new FileStorageAdmission(
          f.dataRoot,
          () => 128n * 1024n * 1024n,
          () => {
            if (readRecoveryExecution(core, f.requestId)?.state === 'prepared')
              preparedCapacityChecks++;
            return 512n * 1024n * 1024n;
          }
        ),
        native: { freeze },
      };
      const input = {
        command: 'restore' as const,
        dataRoot: f.dataRoot,
        bundleRoot: f.bundleRoot,
        workspaceId,
        requestId: f.requestId,
        acknowledgeLostSafety: false,
        expectedRelease: f.manifest.release,
      };
      const path = workspaceDbPath(f.dataRoot, workspaceId);
      const original = sha(readFileSync(path));
      const registry = rows(coreDbPath(f.dataRoot), 'workspace_registry');
      const wrongRoot = join(f.root, 'unrelated-target');
      await expect(
        admitWorkspaceBackupAtCore(owner, { ...input, dataRoot: wrongRoot })
      ).rejects.toBeInstanceOf(WorkspaceRecoveryError);
      expect(existsSync(wrongRoot)).toBe(false);
      expect(readRecoveryExecution(core, f.requestId)).toBeUndefined();
      const placement = vi.fn();
      await expect(
        admitWorkspaceBackupAtCore(owner, input, { atBoundary: placement })
      ).rejects.toMatchObject(legacyPlacementRefusal);
      expect(placement).not.toHaveBeenCalled();
      expect(preparedCapacityChecks).toBeGreaterThan(0);
      await expect(
        f.store.createThread(workspaceId, 'Ordinary mutation remains frozen')
      ).rejects.toMatchObject({ code: 'workspace_frozen' });
      expect(
        getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, freeze)
      ).toBe(true);
      const owned = readRecoveryExecution(core, f.requestId)!;
      expect(owned).toMatchObject({ state: 'prepared', workspace_id: workspaceId });
      expect(owned.proof.manifest).toEqual(f.manifest);
      expect(owned.proof.result.disposition).toBe('quarantined');
      expect(owned.proof.candidateDigest).toBe(
        createHash('sha256')
          .update(JSON.stringify(inventoryRegularFiles(owned.candidate_ref)))
          .digest('hex')
      );
      expect(sha(readFileSync(path))).toBe(original);
      expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(registry);
      await expect(admitWorkspaceBackup(input)).rejects.toMatchObject({ code: 'root-locked' });
    } finally {
      freeze.release();
      core.sqlite.close();
      lock.release();
    }
  }, 120_000);

  it('rejoins the exact Core recovery owner after boot without clearing scoped quarantine', async () => {
    const f = await fixture();
    await expect(prepareLegacyRestore(f)).rejects.toMatchObject(legacyPlacementRefusal);
    const core = openCoreDb(f.dataRoot);
    try {
      const owned = readRecoveryExecution(core, f.requestId)!;
      expect(owned.state).toBe('prepared');
      restoreWorkspaceRecoveryAdmission(core);
      const failures = scopeAdmissionFailures(f.dataRoot);
      expect(failures).toContainEqual({ scope: 'workspace', id: workspaceId, check: 'recovery' });
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      const inspect = vi.fn(() => {
        expect(
          getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
        ).toBeNull();
        return [];
      });
      expect(
        getControlStoreWorkerClient().tryFreezeWorkspace(f.dataRoot, workspaceId, inspect)
      ).toEqual({ status: 'busy' });
      const client = getControlStoreWorkerClient();
      const scope = nativeProductScope(f.dataRoot, { kind: 'workspace', workspaceId });
      const command = {
        database: `workspace:${scope.path}`,
        path: scope.path,
        dataRoot: f.dataRoot,
        productOwner: scope.owner,
        contentMount: scope.contentMount,
        create: false,
        initialize: 'workspace' as const,
      };
      await expect(client.open(command)).rejects.toMatchObject({ code: 'workspace_frozen' });
      expect(() =>
        resumeWorkspaceRecoveryOwner(core, { ...owned, revision: owned.revision + 1 }, inspect)
      ).toThrow(WorkspaceRecoveryError);
      expect(() =>
        resumeWorkspaceRecoveryOwner(core, { ...owned, admission_id: randomUUID() }, inspect)
      ).toThrow(WorkspaceRecoveryError);
      expect(inspect).not.toHaveBeenCalled();
      const resumed = resumeWorkspaceRecoveryOwner(core, owned, inspect);
      if (resumed.status !== 'frozen') throw new Error('Expected the exact boot recovery owner.');
      const native = bindWorkspaceRecoveryNativeOwner(core, owned, resumed);
      expect(native.candidate.freeze).toBe(resumed);
      expect(native.canonical?.freeze).toBe(resumed);
      expect(scopeAdmissionFailures(f.dataRoot)).toEqual(failures);
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      const siblingId = allocateEntityId('ws');
      const sibling = getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, siblingId);
      expect(sibling).toBeTypeOf('function');
      sibling!();
      expect(isScopeAdmitted(f.dataRoot, 'workspace', siblingId)).toBe(true);
      resumed.release();
      expect(
        getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, resumed)
      ).toBe(false);
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
      ).toBeNull();
      const retried = resumeWorkspaceRecoveryOwner(core, owned, inspect);
      if (retried.status !== 'frozen') throw new Error('Expected an explicit exact-owner retry.');
      resumed.release();
      expect(
        getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, retried)
      ).toBe(true);
      retried.release();
      // A superseding independent refusal is a negative fault, never recovery authority.
      refuseScope(f.dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
      expect(() => resumeWorkspaceRecoveryOwner(core, owned, inspect)).toThrow(
        WorkspaceRecoveryError
      );
      expect(scopeAdmissionFailures(f.dataRoot)).toContainEqual({
        scope: 'workspace',
        id: workspaceId,
        check: 'retired',
      });
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
      ).toBeNull();
      expect(readRecoveryExecution(core, f.requestId)).toEqual(owned);
    } finally {
      core.sqlite.close();
    }
  }, 120_000);

  it('keeps native recovery authority exact through freeze, rebinding and deferred posting', async () => {
    const f = await fixture();
    await expect(prepareLegacyRestore(f)).rejects.toMatchObject(legacyPlacementRefusal);
    const core = openCoreDb(f.dataRoot);
    const owned = readRecoveryExecution(core, f.requestId)!;
    expect(owned.state).toBe('prepared');
    restoreWorkspaceRecoveryAdmission(core);
    const frozen = getControlStoreWorkerClient().tryResumeWorkspaceRecovery(
      f.dataRoot,
      workspaceId,
      {
        admissionId: owned.admission_id,
        revision: owned.revision,
        candidateRef: owned.candidate_ref,
      },
      () => []
    );
    const other = getControlStoreWorkerClient().tryFreezeWorkspace(
      join(f.dataRoot, 'foreign-native-scope'),
      workspaceId,
      () => []
    );
    if (frozen.status !== 'frozen' || other.status !== 'frozen')
      throw new Error('Expected independent admitted freezes.');
    const client = getControlStoreWorkerClient();
    const canonicalScope = nativeProductScope(f.dataRoot, { kind: 'workspace', workspaceId });
    const privateRoot = dirname(dirname(owned.candidate_ref));
    const candidateScope = nativeProductScope(
      privateRoot,
      { kind: 'workspace', workspaceId },
      owned.candidate_ref
    );
    const canonicalCommand = {
      database: `workspace:${canonicalScope.path}`,
      path: canonicalScope.path,
      dataRoot: f.dataRoot,
      productOwner: canonicalScope.owner,
      contentMount: canonicalScope.contentMount,
      create: false,
      initialize: 'workspace' as const,
    };
    const candidateCommand = {
      database: `workspace:${candidateScope.path}`,
      path: candidateScope.path,
      dataRoot: privateRoot,
      productOwner: candidateScope.owner,
      contentMount: candidateScope.contentMount,
      create: false,
      initialize: 'workspace' as const,
    };
    const canonicalBefore = rows(canonicalScope.path, 'control_workspaces');
    const threadsBefore = rows(canonicalScope.path, 'control_threads');
    const candidateBefore = rows(candidateScope.path, 'control_workspaces');
    try {
      const native = bindWorkspaceRecoveryNativeOwner(core, owned, frozen);
      if (!native.canonical) throw new Error('Restore must retain its canonical native binding.');
      await client.open(canonicalCommand, native.canonical);
      await client.close(canonicalCommand.database, native.canonical);
      await client.open(candidateCommand, native.candidate);
      await client.close(candidateCommand.database, native.candidate);
      await client.open(candidateCommand, native.candidate);
      await expect(
        f.store.createThread(workspaceId, 'Ordinary publisher stays frozen')
      ).rejects.toMatchObject({
        code: 'workspace_frozen',
      });
      await expect(client.open(candidateCommand)).rejects.toMatchObject({
        code: 'workspace_frozen',
      });
      await expect(client.open(canonicalCommand, native.candidate)).rejects.toBeInstanceOf(Error);
      // The Core Root names the native scope, so another Root's freeze cannot bind or open the candidate.
      expect(() => bindWorkspaceRecoveryNativeOwner(core, owned, other)).toThrow(
        WorkspaceRecoveryError
      );
      await expect(
        client.open(candidateCommand, { freeze: other, binding: native.candidate.binding })
      ).rejects.toBeInstanceOf(Error);
      expect(() =>
        bindWorkspaceRecoveryNativeOwner(core, { ...owned, revision: owned.revision + 1 }, frozen)
      ).toThrow(WorkspaceRecoveryError);
      const replacement = bindWorkspaceRecoveryNativeOwner(core, owned, frozen);
      await expect(client.open(candidateCommand, native.candidate)).rejects.toBeInstanceOf(Error);
      await client.open(candidateCommand, replacement.candidate);
      const resume = await client.pauseForDataRootBackup(candidateCommand.database);
      let settled = false;
      const queued = client
        .write(
          candidateCommand.database,
          [
            {
              mode: 'run',
              sql: 'UPDATE control_workspaces SET revision=revision+1 WHERE id=?',
              parameters: [workspaceId],
            },
          ],
          replacement.candidate
        )
        .then(
          () => ({ accepted: true }),
          (error: unknown) => ({ accepted: false, error })
        )
        .finally(() => {
          settled = true;
        });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(settled).toBe(false);
        frozen.release();
      } finally {
        resume();
      }
      expect(await queued).toMatchObject({ accepted: false, error: expect.any(Error) });
      await expect(client.open(candidateCommand, replacement.candidate)).rejects.toBeInstanceOf(
        Error
      );
      await shutdownControlStoreWorkerClient();
      expect(rows(candidateScope.path, 'control_workspaces')).toEqual(candidateBefore);
      expect(rows(canonicalScope.path, 'control_workspaces')).toEqual(canonicalBefore);
      expect(rows(canonicalScope.path, 'control_threads')).toEqual(threadsBefore);
      expect(readRecoveryExecution(core, f.requestId)).toEqual(owned);
    } finally {
      frozen.release();
      other.release();
      core.sqlite.close();
    }
  }, 120_000);

  it('WM target admission: candidate metadata refusal preserves the original Workspace and history', async () => {
    const f = await fixture();
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const originalIdentity = statSync(originalPath);
    const originalBytes = sha(readFileSync(originalPath));
    const originalWorkspace = rows(originalPath, 'control_workspaces');
    const originalThreads = rows(originalPath, 'control_threads');
    const originalTurns = rows(originalPath, 'control_turns');
    const originalRegistry = rows(coreDbPath(f.dataRoot), 'workspace_registry');
    const originalMembers = rows(coreDbPath(f.dataRoot), 'workspace_members');
    // Fault only the verified candidate's metadata transition after valid owner-created setup.
    const candidatePath = join(f.bundleRoot, 'db/workspace.sqlite');
    const candidate = new Database(candidatePath, { fileMustExist: true });
    try {
      candidate.exec(`CREATE TRIGGER refuse_candidate_metadata BEFORE UPDATE ON control_workspaces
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
    // The retired route refuses before effects. The private owner still reaches the real SQL fault.
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
    await expect(prepareLegacyRestore(f)).rejects.toMatchObject({ code: 'constraint' });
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
    ).resolves.toMatchObject({ disposition: 'quarantined', workspaceId });
    // Target Admission's pre-publication refusal must leave the live authority and exact history intact.
    const currentIdentity = statSync(originalPath);
    expect({ dev: currentIdentity.dev, ino: currentIdentity.ino }).toEqual({
      dev: originalIdentity.dev,
      ino: originalIdentity.ino,
    });
    expect(sha(readFileSync(originalPath))).toBe(originalBytes);
    expect(rows(originalPath, 'control_workspaces')).toEqual(originalWorkspace);
    expect(rows(originalPath, 'control_threads')).toEqual(originalThreads);
    expect(rows(originalPath, 'control_turns')).toEqual(originalTurns);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(originalRegistry);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual(originalMembers);
  });

  it('WM restore step 3: a current-safety copy failure refuses even with lost-safety acknowledgement', async () => {
    const f = await fixture();
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const original = statSync(originalPath);
    const before = sha(readFileSync(originalPath));
    const safety = rows(originalPath, 'evidence_bundles');
    const authority = rows(coreDbPath(f.dataRoot), 'workspace_registry');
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
    await refuses(f, 'recovery-required', [...f.argv, '--acknowledge-lost-safety']);
    // Same-Deployment Restore step 3 preserves provable safety; acknowledgement covers loss only.
    expect(statSync(originalPath).ino).toBe(original.ino);
    expect(sha(readFileSync(originalPath))).toBe(before);
    expect(rows(originalPath, 'evidence_bundles')).toEqual(safety);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(authority);
  }, 120_000);

  it('WM restore step 3: unavailable current config refuses replacement even with lost-safety acknowledgement', async () => {
    const f = await fixture();
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const original = statSync(originalPath);
    const before = sha(readFileSync(originalPath));
    const safety = rows(originalPath, 'evidence_bundles');
    const authority = rows(coreDbPath(f.dataRoot), 'workspace_registry');
    const configPath = join(f.dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
    // Current safety is readable; only the subsequent current-file copy is unavailable.
    rmSync(configPath);
    await refuses(f, 'recovery-required', [...f.argv, '--acknowledge-lost-safety']);
    expect(statSync(originalPath).ino).toBe(original.ino);
    expect(sha(readFileSync(originalPath))).toBe(before);
    expect(rows(originalPath, 'evidence_bundles')).toEqual(safety);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(authority);
    expect(existsSync(configPath)).toBe(false);
  }, 120_000);

  it('WM restore preparation: a refused recovery Audit publishes no replacement or success', async () => {
    const f = await fixture(false, true);
    const originalPath = workspaceDbPath(f.dataRoot, workspaceId);
    const original = statSync(originalPath);
    const before = sha(readFileSync(originalPath));
    const authority = rows(coreDbPath(f.dataRoot), 'workspace_registry');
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
    // The retired route refuses before effects. The private owner still reaches the real SQL fault.
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
    await expect(prepareLegacyRestore(f)).rejects.toMatchObject({ code: 'constraint' });
    // Same-Deployment Restore publishes only after complete private preparation, including Audit.
    expect(statSync(originalPath).ino).toBe(original.ino);
    expect(sha(readFileSync(originalPath))).toBe(before);
    expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(authority);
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
    ).resolves.toMatchObject({ disposition: 'quarantined', workspaceId });
  });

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
    await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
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
      const remove = storageFiles.removeAuthoredFileSync;
      const reap = vi.spyOn(storageFiles, 'removeAuthoredFileSync').mockImplementation((path) => {
        if (path === predecessorDb) throw new Error('Retain the exact W1 predecessor.');
        return remove(path);
      });
      try {
        await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
          disposition: 'restored',
        });
        expect(reap).toHaveBeenCalledWith(predecessorDb);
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
        remove(predecessorDb);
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
      if (backupOwner === 'old-owner')
        core.sqlite.transaction(() => {
          core.sqlite
            .prepare(`INSERT INTO users
        (id, kind, display_name, email, email_verified, created_at, updated_at, status)
        VALUES (?, 'human', 'Current owner', ?, 0, ?, ?, 'active')`)
            .run(currentOwner, `${currentOwner}@example.invalid`, Date.now(), Date.now());
          core.sqlite
            .prepare(`INSERT INTO workspace_members
        (workspace_id,user_id,status,invitation_id,joined_at,removed_at,revision,created_at,updated_at)
        VALUES (?,?,'active',NULL,?,NULL,1,?,?)`)
            .run(workspaceId, currentOwner, changedAt, changedAt, changedAt);
          core.sqlite
            .prepare(`UPDATE workspace_registry SET owner_user_id=?, revision=revision+1, updated_at=?
        WHERE workspace_id=?`)
            .run(currentOwner, changedAt, workspaceId);
          core.sqlite
            .prepare(`UPDATE workspace_members SET status='removed', removed_at=?, revision=revision+1,
        updated_at=? WHERE workspace_id=? AND user_id=?`)
            .run(changedAt, changedAt, workspaceId, f.ownerId);
        })();
      core.sqlite.close();
      const db = openWorkspaceDb(f.dataRoot, workspaceId);
      try {
        recordWorkspaceEvidenceBundle(db, {
          id: 'evb_current_hold',
          workspaceId,
          threadId: null,
          goalId: null,
          turnId: null,
          agentSessionId: null,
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
          message: expect.stringContaining('workspace.unarchive'),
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
      expect(getControlStoreWorkerClient().readAdmittedNanoHost(f.dataRoot, () => true).state).toBe(
        'unavailable'
      );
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
    await expect(runCli(argv, () => {}, f)).rejects.toMatchObject({
      code: 'recovery-required',
      message: expect.stringContaining('workspace.archive'),
    });
    expect(f.channelTurnId).toBeDefined();
    await f.store.completeTurn(f.channelTurnId!, {
      status: 'completed',
      completedAt: new Date().toISOString(),
    });
    await archiveRestorePredecessor(f);
    const predecessor = workspaceDbPath(f.dataRoot, workspaceId);
    rmSync(predecessor);
    const backup = inventoryRegularFiles(f.bundleRoot);
    const retained = [
      'workspace_registry',
      'recurring_schedules',
      'idempotency_requests',
      'audit_events',
    ];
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

// Abandon readmission requires current authority and an authoritative open before serving.
// Use the bound manager and the original native reply; unchanged Policy may elide close/activate.
describe('Recovery readmission joins bound native Policy publication', () => {
  it.each(['current-owner', 'revoked-credential', 'released-freeze'] as const)(
    'keeps serving excluded until publication and fresh ownership: %s',
    async (fault) => {
      const f = await readmissionFixture();
      const core = f.owner.core;
      const token = createOpenKitAccessTokenRecord(core, {
        ownerUserId: f.ownerId,
        scope: 'server-admin',
        workspaceIds: [],
        expiresAt: '2999-01-01T00:00:00.000Z',
      });
      const actor = {
        kind: 'token' as const,
        userId: token.record.ownerUserId,
        tokenId: token.tokenId,
        tokenScope: token.record.scope,
        tokenWorkspaceIds: token.record.workspaceIds,
      };
      let replyReleased = false;
      let authorityCheckedAfterReply = false;
      const currentAuthority = () => {
        requireAdministratorOperation(core, actor, 'api.call');
        if (replyReleased) authorityCheckedAfterReply = true;
      };
      const owner = { ...f.owner, actor, currentAuthority };
      currentAuthority();
      const selected = {
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      await expect(finishWorkspaceRecoveryAtCore(owner, selected)).rejects.toMatchObject(
        legacyPlacementRefusal
      );
      const report = await abandonWorkspaceRecoveryAtCore(owner, {
        ...selected,
        command: 'abandon',
      });
      expect(report).toMatchObject({ disposition: 'abandoned', workspaceId });
      const abandoned = readRecoveryExecution(core, f.requestId);
      expect(abandoned?.state).toBe('abandoned');
      const failures = scopeAdmissionFailures(f.dataRoot);
      const sibling = f.store.getWorkspace(f.sibling.id);
      const previous = f.runtimeConfigManager.current();
      await f.runtimeConfigManager.bindNativePolicyPublication(core);
      const client = getControlStoreWorkerClient();
      const publish = client.runtimePolicyPublication.bind(client);
      expect((await publish(core, { kind: 'inspect' })).state).toBe('active');
      let releaseInspect!: () => void;
      const release = new Promise<void>((resolve) => {
        releaseInspect = resolve;
      });
      let inspectArrived!: () => void;
      const inspected = new Promise<void>((resolve) => {
        inspectArrived = resolve;
      });
      let held = false;
      const publication = vi
        .spyOn(client, 'runtimePolicyPublication')
        .mockImplementation(async (db, input) => {
          // Always await the real native owner. Only its original reply is delayed.
          const result = await publish(db, input);
          if (db === core && input.kind === 'inspect' && !held) {
            held = true;
            inspectArrived();
            await release;
          }
          return result;
        });
      let settled = false;
      let completion: Promise<unknown> | undefined;
      try {
        const pending = Promise.resolve(
          activateWorkspaceRecoveryAtCore(owner, { ...f.activation, currentAuthority })
        );
        const outcome = pending.then(
          (value) => {
            settled = true;
            return { status: 'fulfilled' as const, value };
          },
          (error: unknown) => {
            settled = true;
            return { status: 'rejected' as const, error };
          }
        );
        completion = outcome;
        expect(
          await Promise.race([
            inspected.then(() => 'native-reply-held'),
            outcome.then(() => 'recovery-settled'),
          ])
        ).toBe('native-reply-held');
        expect(held).toBe(true);
        expect(settled).toBe(false);
        expect(
          getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
        ).toBe(true);
        expect(
          getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
        ).toBeNull();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
        expect(() => f.store.getWorkspace(workspaceId)).toThrow();
        expect(f.runtimeConfigManager.current()).toBe(previous);
        expect(readRecoveryExecution(core, f.requestId)).toEqual(abandoned);
        expect(scopeAdmissionFailures(f.dataRoot)).toEqual(failures);
        expect(f.store.getWorkspace(f.sibling.id)).toEqual(sibling);

        if (fault === 'revoked-credential') revokeOpenKitAccessTokenRecord(core, token.tokenId);
        if (fault === 'released-freeze') f.freeze.release();
        replyReleased = true;
        releaseInspect();
        const result = await outcome;
        expect(settled).toBe(true);
        expect(readRecoveryExecution(core, f.requestId)).toEqual(abandoned);
        expect(f.store.getWorkspace(f.sibling.id)).toEqual(sibling);
        if (fault === 'current-owner') {
          expect(result.status).toBe('fulfilled');
          if (result.status !== 'fulfilled') throw new Error('Recovery did not complete.');
          expect(result.value).toEqual(report);
          expect(authorityCheckedAfterReply).toBe(true);
          expect(f.runtimeConfigManager.current()).not.toBe(previous);
          expect(
            f.runtimeConfigManager
              .current()
              .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace
              .name
          ).toBe('Current recovered configuration');
          expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(true);
          expect(f.store.getWorkspace(workspaceId).id).toBe(workspaceId);
          expect(f.store.getThread(workspaceId, f.staleThread.id)).toEqual(f.staleThread);
          expect(scopeAdmissionFailures(f.dataRoot)).toEqual(
            failures.filter(
              (failure) =>
                failure.scope !== 'workspace' ||
                failure.id !== workspaceId ||
                failure.check !== 'recovery'
            )
          );
          f.freeze.release();
          const admission = getControlStoreWorkerClient().enterWorkspaceMutation(
            f.dataRoot,
            workspaceId
          );
          expect(admission).toBeTypeOf('function');
          admission!();
        } else {
          // This direct module API propagates owner refusal; it does not map every
          // rejection to the public source-capture operation's recovery-required code.
          expect(result.status).toBe('rejected');
          if (result.status !== 'rejected') throw new Error('Recovery unexpectedly completed.');
          expect(result.error).toBeInstanceOf(Error);
          expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
          expect(
            getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
          ).toBeNull();
          expect(() => f.store.getWorkspace(workspaceId)).toThrow();
          expect(scopeAdmissionFailures(f.dataRoot)).toEqual(failures);
          expect(
            getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
          ).toBe(fault !== 'released-freeze');
          if (fault === 'released-freeze') {
            expect(f.runtimeConfigManager.current()).toBe(previous);
          }
        }
      } finally {
        releaseInspect();
        await completion;
        publication.mockRestore();
      }
    }
  );
});

/** Reads an independent stopped byte copy, never opens the selected source to prepare an oracle. */
function q05RetainedRows(root: string, source: string, label: string) {
  const copy = join(root, `q05-${label}.sqlite`);
  copyFileSync(source, copy);
  if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${copy}-wal`);
  const db = new Database(copy, { readonly: true, fileMustExist: true });
  try {
    return Object.fromEntries(
      [
        'control_workspaces',
        'control_threads',
        'control_turns',
        'control_product_entries',
        'idempotency_requests',
        'audit_events',
        'pending_requests',
      ].map((table) => [
        table,
        // Row contents, including sequence/revision/lineage, stay exact. Rowid is not an owner.
        db
          .prepare(`SELECT * FROM "${table}"`)
          .all()
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ])
    );
  } finally {
    db.close();
  }
}

/** Exact byte inputs, captured before SQLite can create or recover its own sidecars. */
function q05InputBinding(path: string) {
  if (!existsSync(path) || !statSync(path).isFile()) return undefined;
  const file = statSync(path);
  const inputs = Object.fromEntries(
    ['', '-wal', '-journal'].map((suffix) => {
      const name = path + suffix;
      return [
        suffix,
        existsSync(name) ? { bytes: statSync(name).size, sha256: sha(readFileSync(name)) } : null,
      ];
    })
  );
  return { path, inode: `${file.dev}:${file.ino}`, inputs };
}
type Q05InputBinding = NonNullable<ReturnType<typeof q05InputBinding>>;
function q05SameInputs(left: Q05InputBinding['inputs'], right: Q05InputBinding['inputs']) {
  return JSON.stringify(left) === JSON.stringify(right);
}
/** A shared sequence orders actual completed integrity before the original placement/registration edges. */
/** Ties the source, its verified private copy and the final candidate to the actual W1 post. */
function q05ObserveMain(inspectedPath: string, stagedPath: string) {
  const source = q05InputBinding(inspectedPath)!;
  const connections: string[] = [];
  const stagedInspections: { result: unknown; queryOnly: number; readonly: boolean }[] = [];
  const privateInspections: {
    inode: string;
    beforeConstructor: Q05InputBinding;
    sourceBeforeIntegrity: Q05InputBinding | undefined;
    readonly: boolean;
    queryOnly: number;
    inTransaction: boolean;
    result: unknown;
  }[] = [];
  const privateBindings = new WeakMap<Database.Database, Q05InputBinding>();
  let active = false;
  recoveryInspectionObservation.beforeConstruct = (path) => {
    if (!active || typeof path !== 'string') return undefined;
    const binding = q05InputBinding(path);
    if (!binding) return undefined;
    if (binding.inode === source.inode) {
      connections.push(path);
      return undefined;
    }
    if (q05SameInputs(binding.inputs, source.inputs)) return binding;
  };
  recoveryInspectionObservation.onConstruct = (sqlite, before) => {
    if (!before) return;
    expect(q05InputBinding(sqlite.name)?.inode).toBe(before.inode);
    privateBindings.set(sqlite, before);
  };
  const pragma = Database.prototype.pragma;
  const observation = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
    this: Database.Database,
    ...args: Parameters<Database.Database['pragma']>
  ) {
    const binding = active && args[0] === 'quick_check' ? privateBindings.get(this) : undefined;
    const sourceBeforeIntegrity = binding ? q05InputBinding(inspectedPath) : undefined;
    const result = pragma.apply(this, args);
    if (binding) {
      expect(q05InputBinding(this.name)?.inode).toBe(binding.inode);
      privateInspections.push({
        inode: binding.inode,
        beforeConstructor: binding,
        sourceBeforeIntegrity,
        readonly: this.readonly,
        queryOnly: Number(pragma.call(this, 'query_only', { simple: true })),
        inTransaction: this.inTransaction,
        result,
      });
    }
    if (active && this.name === stagedPath && args[0] === 'integrity_check') {
      stagedInspections.push({
        result,
        readonly: this.readonly,
        queryOnly: Number(pragma.call(this, 'query_only', { simple: true })),
      });
    }
    return result;
  });
  return {
    connections,
    privateInspections,
    stagedInspections,
    async calibrate(root: string) {
      const scratch = mkdtempSync(join(root, 'q05-calibration-'));
      try {
        const path = join(scratch, 'workspace.sqlite');
        for (const entry of Object.entries(source.inputs)) {
          const [suffix, file] = entry;
          if (!file) continue;
          await copyFileForCut({
            sourcePath: inspectedPath + suffix,
            destinationPath: path + suffix,
            maxBytes: file.bytes,
            mode: 0o600,
          });
        }
        active = true;
        const db = openRecoveryDatabase(path);
        try {
          expect(privateInspections).toHaveLength(0);
          expect(db.pragma('quick_check', { simple: true })).toBe('ok');
          expect(privateInspections).toHaveLength(1);
          expect(privateInspections[0]?.beforeConstructor.inputs).toEqual(source.inputs);
        } finally {
          db.close();
        }
        expect(connections).toEqual([]);
        expect(stagedInspections).toEqual([]);
      } finally {
        active = false;
        privateInspections.length = 0;
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    start() {
      active = true;
    },
    stop() {
      active = false;
    },
    restore() {
      active = false;
      recoveryInspectionObservation.beforeConstruct = undefined;
      recoveryInspectionObservation.onConstruct = undefined;
      observation.mockRestore();
    },
  };
}

describe('Q05 live selected recovery inspection policy', () => {
  it('verifies the byte-exact private backup before posting W1 and keeps its source read-only', async () => {
    const f = await fixture();
    await archiveRestorePredecessor(f);
    const archived = workspaceDbPath(f.dataRoot, workspaceId);
    const portable = join(f.bundleRoot, 'db/workspace.sqlite');
    const source = q05InputBinding(portable)!;
    const retained = q05RetainedRows(f.root, portable, 'w1-bundle');
    const stage = workspaceRestoreStagePath(f.dataRoot, workspaceId, 2);
    const main = q05ObserveMain(portable, workspaceDbPath(stage, workspaceId));
    const original = Worker.prototype.postMessage;
    let checkedAtPost = 0;
    let stagedAtPost: typeof main.stagedInspections = [];
    let selectorAtPost: string | undefined;
    const posts = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      ...args: Parameters<Worker['postMessage']>
    ) {
      const [message] = args;
      if (
        message.operation === 'write' &&
        message.statements?.some(({ parameters }: { parameters?: unknown[] }) =>
          parameters?.includes(f.requestId)
        )
      ) {
        checkedAtPost = main.privateInspections.length;
        stagedAtPost = [...main.stagedInspections];
        selectorAtPost = workspaceDbPath(f.dataRoot, workspaceId);
      }
      return original.apply(this, args);
    });
    const corePath = coreDbPath(f.dataRoot);
    const members = rows(corePath, 'workspace_members');
    try {
      await main.calibrate(f.root);
      main.start();
      await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
        disposition: 'restored',
        workspaceId,
      });
      main.stop();
      expect(checkedAtPost).toBeGreaterThan(0);
      expect(stagedAtPost).toEqual([{ result: 'ok', queryOnly: 1, readonly: true }]);
      expect(selectorAtPost).toBe(archived);
      expect(main.connections).toEqual([]);
      for (const inspection of main.privateInspections.slice(0, checkedAtPost)) {
        expect(inspection.inode).not.toBe(source.inode);
        expect(inspection.beforeConstructor.inputs).toEqual(source.inputs);
        expect(inspection.sourceBeforeIntegrity).toEqual(source);
        expect(inspection.readonly).toBe(true);
        expect(inspection.queryOnly).toBe(1);
        expect(inspection.inTransaction).toBe(false);
        expect(inspection.result).toBe('ok');
      }
      expect(q05InputBinding(portable)).toEqual(source);
      expect(q05RetainedRows(f.root, portable, 'w1-bundle-after')).toEqual(retained);
      const selected = workspaceDbPath(f.dataRoot, workspaceId);
      expect(selected).not.toBe(archived);
      const bytes = readFileSync(selected);
      expect(q05RetainedRows(f.root, selected, 'w1-selected').control_threads).toEqual(
        retained.control_threads
      );
      expect(rows(corePath, 'workspace_members')).toEqual(members);
      await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
        disposition: 'restored',
        workspaceId,
      });
      expect(workspaceDbPath(f.dataRoot, workspaceId)).toBe(selected);
      expect(readFileSync(selected)).toEqual(bytes);
    } finally {
      main.restore();
      posts.mockRestore();
    }
  }, 120_000);
});

it('S4P FIX-2 closes a cold canonical restore source only for its current prepared request', async () => {
  const f = await fixture();
  await expect(runCli(f.argv, () => {}, f)).rejects.toMatchObject({
    code: 'recovery-required',
    message: expect.stringContaining('workspace.archive'),
  });
  await expect(prepareLegacyRestore(f)).rejects.toMatchObject(legacyPlacementRefusal);
  await shutdownControlStoreWorkerClient();
  const core = openCoreDb(f.dataRoot);
  try {
    const original = readRecoveryExecution(core, f.requestId)!;
    expect(original.state).toBe('prepared');
    restoreWorkspaceRecoveryAdmission(core);
    const freeze = resumeWorkspaceRecoveryOwner(core, original, () => []);
    if (freeze.status !== 'frozen') throw new Error('Expected the retained restore owner.');
    const posts = vi.spyOn(Worker.prototype, 'postMessage');
    try {
      const { canonical } = bindWorkspaceRecoveryNativeOwner(core, original, freeze);
      if (!canonical) throw new Error('Expected the original canonical source.');
      const client = getControlStoreWorkerClient();
      expect(client.enterWorkspaceMutation(f.dataRoot, workspaceId)).toBeNull();
      await client.closeWorkspaceForRecovery(canonical);
      expect(readRecoveryExecution(core, f.requestId)).toEqual(original);
      expect(
        posts.mock.calls.filter(
          ([message]) => message?.operation === 'open' && message.path === canonical.binding.path
        )
      ).toHaveLength(0);
      freeze.release();
      await expect(client.closeWorkspaceForRecovery(canonical)).rejects.toMatchObject({
        code: 'precondition',
        commit: 'not-committed',
      });
    } finally {
      posts.mockRestore();
      freeze.release();
    }
  } finally {
    core.sqlite.close();
  }
}, 120_000);
