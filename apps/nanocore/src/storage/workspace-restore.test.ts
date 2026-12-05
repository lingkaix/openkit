import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';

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
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isMainThread, type Worker as NativeWorker, Worker } from 'node:worker_threads';
import { WORKSPACE_RESOURCE_POLICY_FEATURE, WorkspaceConfigSchema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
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
import { startCapabilityCall } from '../capability/usage-ledger.js';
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
import { openCoreDb, openWorkspaceDb } from './db.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { nanoHostStoreDescriptor } from './nanohost-store-descriptor.js';
import { serverWorkStorageDescriptor } from './server-work-schema.js';
import { WORKSPACE_BACKUP_DATABASE_FORMATS } from './workspace-backup.js';
import {
  parseWorkspaceBackupManifest,
  withVerifiedWorkspaceBackupBundle,
} from './workspace-backup-bundle.js';
import { protectCapture } from './workspace-capture-protection.js';
import { nativeProductScope, readNativeTurnHistory } from './workspace-file-records.js';
import { archiveWorkspace } from './workspace-lifecycle.js';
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
  workspaceRecoveryPredecessorRoot,
} from './workspace-recovery-journal.js';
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
    | ((sqlite: import('better-sqlite3').Database, before?: Q05InputBinding) => void)
    | undefined,
  native: undefined as
    | {
        corePath: string;
        inspectedPath: string;
        inspectedInode: string;
        inputs: Q05InputBinding['inputs'];
        admissionId: string;
        workspaceId: string;
        gate: SharedArrayBuffer;
      }
    | undefined,
  posts: [] as { id: number; database: string; admissionId: string; workspaceId: string }[],
  replies: [] as { id: number; status: string; operation: string }[],
  shutdownReplies: [] as number[],
  workerEntries: 0,
  privateNative: [] as Array<{
    path: string;
    inode: string;
    beforeConstructor: Q05InputBinding;
    sourceBeforeIntegrity: Q05InputBinding;
    readonly: boolean;
    queryOnly: number;
    inTransaction: boolean;
    result: unknown;
    order: number;
  }>,
  boundaries: [] as Array<{ edge: string; order: number; integrityOrder: number }>,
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

const registrationInterception = vi.hoisted(() => ({
  selected: undefined as
    | {
        corePath: string;
        admissionId: string;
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
      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const message = args[0] as
          | {
              __openkitQ05PrivateIntegrity?: (typeof recoveryInspectionObservation.privateNative)[number];
            }
          | undefined;
        if (event === 'message' && message?.__openkitQ05PrivateIntegrity) {
          // Observer metadata is consumed here, never presented as an unknown reply to the real client.
          recoveryInspectionObservation.privateNative.push(message.__openkitQ05PrivateIntegrity);
          return true;
        }
        return super.emit(event, ...args);
      }
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const selected = registrationInterception.selected;
        if (!selected) {
          const inspection = recoveryInspectionObservation.native;
          if (!inspection) {
            super(filename, options);
            return;
          }
          const prelude = `
        const recoveryJournalFact = ${recoveryJournalFact.toString()};
            const { workerData, parentPort } = require('node:worker_threads');
            const fs = require('node:fs');
            const { createHash } = require('node:crypto');
            const Module = require('node:module');
            const facts = workerData.q05Inspection;
            const gate = new Int32Array(facts.gate);
            const bindings = new WeakMap();
            const inputBinding = (path) => {
              if (typeof path !== 'string' || !fs.existsSync(path) || !fs.statSync(path).isFile()) return;
              const file = fs.statSync(path);
              const inputs = Object.fromEntries(['', '-wal', '-journal'].map(suffix => {
                const name = path + suffix;
                return [suffix, fs.existsSync(name) ? {bytes:fs.statSync(name).size,sha256:createHash('sha256').update(fs.readFileSync(name)).digest('hex')} : null];
              }));
              return {path,inode:file.dev+':'+file.ino,inputs};
            };
            const sameInputs = (a,b) => JSON.stringify(a) === JSON.stringify(b);
            const databaseModule = require.resolve(workerData.q05DatabaseModule);
            if (require.cache[databaseModule]) throw new Error('Q05 driver loaded before its constructor observer.');
            const loadJs = Module._extensions['.js'];
            const hook = function(mod, filename) {
              loadJs(mod, filename);
              if (filename !== databaseModule) return;
              const Driver = mod.exports;
              mod.exports = new Proxy(Driver, {construct(target,args,newTarget) {
                const before = inputBinding(args[0]);
                const source = before && inputBinding(facts.inspectedPath);
                const selected = before && before.inode === facts.inspectedInode;
                const privateCopy = before && !selected && source?.inode === facts.inspectedInode && sameInputs(before.inputs,facts.inputs) && sameInputs(source.inputs,facts.inputs);
                const sqlite = Reflect.construct(target,args,newTarget);
                if (selected || privateCopy) bindings.set(sqlite,{before,privateCopy});
                return sqlite;
              }});
              if (Module._extensions['.js'] === hook) Module._extensions['.js'] = loadJs;
            };
            Module._extensions['.js'] = hook;
            const Database = require(databaseModule);
            const pragma = Database.prototype.pragma;
            const execute = Database.prototype.exec;
            Database.prototype.pragma = function(sql, ...args) {
              const binding = bindings.get(this);
              const sourceBeforeIntegrity = binding?.privateCopy && inputBinding(facts.inspectedPath);
              const result = pragma.call(this, sql, ...args);
              if (/^integrity_check(?:\\s|$)/i.test(sql) && binding) {
                if (result !== 'ok') throw new Error('Q05 native integrity observation was not ok.');
                const current = inputBinding(this.name);
                if (current?.inode !== binding.before.inode) throw new Error('Q05 actual native inspection binding changed.');
                const order = Atomics.add(gate,3,1)+1;
                Atomics.compareExchange(gate,4,0,order);
                if (binding.privateCopy) {
                  if (sourceBeforeIntegrity?.inode !== facts.inspectedInode || !sameInputs(sourceBeforeIntegrity.inputs,facts.inputs)) throw new Error('Q05 private native source bytes changed.');
                  Atomics.add(gate,5,1);
                  parentPort.postMessage({__openkitQ05PrivateIntegrity:{path:this.name,inode:binding.before.inode,beforeConstructor:binding.before,sourceBeforeIntegrity,readonly:this.readonly,queryOnly:pragma.call(this,'query_only',{simple:true}),inTransaction:this.inTransaction,result,order}});
                } else Atomics.add(gate,0,1);
              }
              return result;
            };
            Database.prototype.exec = function(sql) {
              const result = execute.call(this, sql);
              if (/^COMMIT$/i.test(sql) && this.name === facts.corePath) {
                const row = recoveryJournalFact(this, facts.admissionId, require('node:path').resolve(this.name,'../../..'), require('node:fs').readFileSync, require('node:crypto').createHash);
                if (row?.state === 'finished' && row.workspace_id === facts.workspaceId) {
                  if (this.inTransaction) throw new Error('Q05 covering COMMIT is still active.');
                  Atomics.store(gate,2,pragma.call(this,'synchronous',{simple:true}));
                  Atomics.add(gate,1,1);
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
              q05Inspection: inspection,
              q05DatabaseModule: require.resolve('better-sqlite3'),
            },
          });
          recoveryInspectionObservation.workerEntries += 1;
          const post = this.postMessage.bind(this);
          const selectedIds = new Set<number>();
          this.postMessage = (message, ...args) => {
            if (
              message.operation === 'recovery-target-registration' &&
              message.database === `core:${inspection.corePath}` &&
              message.input?.admissionId === inspection.admissionId &&
              message.input?.workspaceId === inspection.workspaceId
            ) {
              const gate = new Int32Array(inspection.gate);
              recoveryInspectionObservation.boundaries.push({
                edge: 'registration-post',
                order: Atomics.add(gate, 3, 1) + 1,
                integrityOrder: Atomics.load(gate, 4),
              });
              selectedIds.add(message.id);
              recoveryInspectionObservation.posts.push({
                id: message.id,
                database: message.database,
                admissionId: message.input.admissionId,
                workspaceId: message.input.workspaceId,
              });
            }
            return post(message, ...args);
          };
          this.on('message', (reply) => {
            if (selectedIds.has(reply.id))
              recoveryInspectionObservation.replies.push({
                id: reply.id,
                status: reply.status,
                operation: reply.operation,
              });
            if (reply.status === 'ok' && reply.operation === 'shutdown')
              recoveryInspectionObservation.shutdownReplies.push(reply.id);
          });
          return;
        }
        const prelude = `
        const recoveryJournalFact = ${recoveryJournalFact.toString()};
          const { workerData } = require('node:worker_threads');
          const Database = require(workerData.databaseModule);
          const execute = Database.prototype.exec;
          const gate = workerData.gate;
          Database.prototype.exec = function(sql) {
            const result = execute.call(this, sql);
            if (/^COMMIT$/i.test(sql) && this.name === workerData.corePath && Atomics.load(gate, 2)) {
              const admission = recoveryJournalFact(this, workerData.admissionId, require('node:path').resolve(this.name,'../../..'), require('node:fs').readFileSync, require('node:crypto').createHash);
              if (admission?.state === 'finished' && admission.workspace_id === workerData.workspaceId &&
                  Atomics.load(gate, 0) === 0) {
                Atomics.store(gate, 3, this.pragma('synchronous', { simple: true }));
                if (this.inTransaction) throw new Error('Registration COMMIT is still active.');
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
            message.operation === 'recovery-target-registration' &&
            message.database === `core:${selected.corePath}` &&
            message.input?.admissionId === selected.admissionId &&
            message.input?.workspaceId === selected.workspaceId
          ) {
            if (registrationInterception.worker)
              throw new Error('Duplicate selected native registration post.');
            registrationInterception.worker = this;
            Atomics.store(new Int32Array(selected.gate), 2, 1);
            this.on('message', (reply) => {
              if (reply.id === message.id) registrationInterception.replied = true;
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
  registrationInterception.selected = undefined;
  registrationInterception.worker = undefined;
  registrationInterception.replied = false;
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
  if (channelHistory) {
    const turn = await store.createTurn(workspaceId, DEMO_THREAD_ID, 'Historical channel request', {
      kind: 'user',
      id: ownerId,
    });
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

/** Reaches boot quarantine through a real interrupted restore, with stale live read models. */
async function readmissionFixture(
  priorRecovery = false,
  interruption: 'before-target-rename' | 'after-target-rename' = 'before-target-rename',
  prepareCurrent?: (f: Awaited<ReturnType<typeof fixture>>, siblingId: string) => Promise<void>
) {
  const f = await fixture();
  let foreignRuntimeConfigManager: ReturnType<typeof createRuntimeConfigManager> | undefined;
  if (priorRecovery) {
    const foreignDataRoot = join(f.root, 'foreign-data-root');
    await createDemoStore({ dataRoot: foreignDataRoot });
    foreignRuntimeConfigManager = createRuntimeConfigManager({ dataRoot: foreignDataRoot });
  }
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
  await prepareCurrent?.(f, sibling.id);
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
  const input = {
    command: 'restore' as const,
    dataRoot: f.dataRoot,
    bundleRoot: f.bundleRoot,
    workspaceId,
    requestId: f.requestId,
    acknowledgeLostSafety: false,
    expectedRelease: f.manifest.release,
  };
  const priorRequestId = priorRecovery ? randomUUID() : undefined;
  if (priorRequestId) {
    await expect(
      admitWorkspaceBackup({ ...input, requestId: priorRequestId })
    ).resolves.toMatchObject({
      disposition: 'restored',
      workspaceId,
    });
  }
  let interrupted = false;
  await expect(
    admitWorkspaceBackup(input, {
      atBoundary: (point) => {
        if (point !== interruption) return;
        interrupted = true;
        throw new Error('Interrupt canonical placement for boot readmission.');
      },
    })
  ).rejects.toMatchObject({ code: 'recovery-required' });
  expect(interrupted).toBe(true);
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
    input,
    freeze,
    owner,
    activation,
    priorRequestId,
    foreignRuntimeConfigManager,
  };
}

/** Closes the live predecessor before invoking the stopped W7 command. */
async function archiveRestorePredecessor(f: Awaited<ReturnType<typeof fixture>>) {
  const coreDb = openCoreDb(f.dataRoot);
  try {
    await openAdmittedTestNanoHost(coreDb);
    const archived = await archiveWorkspace(
      { coreDb, workspaceId, store: f.store },
      { kind: 'user', userId: f.ownerId },
      false
    );
    expect(archived.state).toBe('archived');
  } finally {
    coreDb.sqlite.close();
    await shutdownControlStoreWorkerClient();
  }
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

  it('retains the actual committed registration after its native host loses the FULL reply, then resolves by explicit selected replay', async () => {
    const f = await readmissionFixture(false, 'after-target-rename');
    await shutdownControlStoreWorkerClient();
    const gate = new Int32Array(new SharedArrayBuffer(16));
    registrationInterception.selected = {
      corePath: coreDbPath(f.dataRoot),
      admissionId: f.requestId,
      workspaceId,
      gate: gate.buffer as SharedArrayBuffer,
    };
    const client = getControlStoreWorkerClient();
    const publish = client.recoveryTargetRegistration.bind(client);
    let nativeFailure: unknown;
    const publication = vi
      .spyOn(client, 'recoveryTargetRegistration')
      .mockImplementation(async (...args) => {
        try {
          return await publish(...args);
        } catch (error) {
          nativeFailure = error;
          throw error;
        }
      });
    const core = f.owner.core;
    core.sqlite.pragma('query_only = ON');
    const selected = {
      dataRoot: f.dataRoot,
      workspaceId,
      selection: { kind: 'admission' as const, requestId: f.requestId },
    };
    const placed = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
    const before = readRecoveryExecution(core, f.requestId)!;
    const tuple = () =>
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
        ].map((table) => [table, rows(coreDbPath(f.dataRoot), table)])
      );
    let settled = false;
    let command: Promise<unknown> | undefined;
    try {
      command = finishWorkspaceRecoveryAtCore(f.owner, selected).then(
        (result) => {
          settled = true;
          return { result };
        },
        (error) => {
          settled = true;
          return { error };
        }
      );
      while (Atomics.load(gate, 0) === 0 && !settled) await nextTurn();
      expect(
        Atomics.load(gate, 0),
        'Selected registration did not reach its actual native post-COMMIT gate.'
      ).toBe(1);
      expect(settled).toBe(false);
      expect(registrationInterception.replied).toBe(false);
      expect(Atomics.load(gate, 3)).toBe(2);
      const committed = tuple();
      const finished = readRecoveryExecution(core, f.requestId)!;
      expect(finished).toMatchObject({ state: 'finished', revision: before.revision + 1 });
      expect(finished.proof.result).toMatchObject({ disposition: 'restored', workspaceId });
      expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
      const host = registrationInterception.worker;
      expect(host).toBeDefined();
      await host!.terminate();
      expect(await command).toHaveProperty('error');
      expect(nativeFailure).toMatchObject({ code: 'unavailable', commit: 'unknown' });
      expect(registrationInterception.replied).toBe(false);
      expect(tuple()).toEqual(committed);
      expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
      expect(
        getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
      ).toBe(true);
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      registrationInterception.selected = undefined;
      await shutdownControlStoreWorkerClient();
      expect(inspectWorkspaceRecoveryAtCore(core, selected)).toMatchObject({
        command: 'inspect',
        disposition: 'restored',
        workspaceId,
        selection: selected.selection,
      });
      const replayPublication = vi.spyOn(
        getControlStoreWorkerClient(),
        'recoveryTargetRegistration'
      );
      try {
        const replay = await finishWorkspaceRecoveryAtCore(f.owner, selected);
        expect(replay).toEqual({
          ...finished.proof.result,
          command: 'finish',
          selection: selected.selection,
        });
        expect(replayPublication).not.toHaveBeenCalled();
      } finally {
        replayPublication.mockRestore();
      }
      expect(publication).toHaveBeenCalledTimes(1);
      expect(tuple()).toEqual(committed);
      expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
    } finally {
      registrationInterception.selected = undefined;
      Atomics.store(gate, 1, 1);
      Atomics.notify(gate, 1);
      if (registrationInterception.worker) await registrationInterception.worker.terminate();
      await command;
      publication.mockRestore();
    }
  }, 120_000);

  it.each(['credential-revoked', 'freeze-released', 'registry-deleted'] as const)(
    'refuses selected registration after %s while its actual Core post is deferred',
    async (fault) => {
      const f = await readmissionFixture(false, 'after-target-rename');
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
      const client = getControlStoreWorkerClient();
      const scope = nativeProductScope(f.dataRoot, { kind: 'server' });
      const database = `core:${scope.path}`;
      await client.open({
        database,
        path: scope.path,
        dataRoot: f.dataRoot,
        create: false,
        initialize: 'core',
        productOwner: scope.owner,
        contentMount: scope.contentMount,
      });
      let release = await client.pauseForDataRootBackup(database);
      const selected = {
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      const tuple = () =>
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
          ].map((table) => [table, rows(scope.path, table)])
        );
      const before = tuple();
      let expected = before;
      const placed = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
      core.sqlite.pragma('query_only = ON');
      const publication = vi.spyOn(client, 'recoveryTargetRegistration');
      const actualOpen = client.open.bind(client);
      let upstreamOpenRejected = false;
      let upstreamOpenFailure: unknown;
      const opening = vi.spyOn(client, 'open').mockImplementation((...args) => {
        const operation = actualOpen(...args);
        void operation.catch((error: unknown) => {
          if (args[0].database === database) {
            upstreamOpenRejected = true;
            upstreamOpenFailure = error;
          }
        });
        return operation;
      });
      const posts = vi.spyOn(Worker.prototype, 'postMessage');
      const registrationPosts = () =>
        posts.mock.calls.filter(
          ([message]) =>
            message.operation === 'recovery-target-registration' &&
            message.database === database &&
            message.input?.admissionId === f.requestId &&
            message.input?.workspaceId === workspaceId
        );
      let settled = false;
      const command = finishWorkspaceRecoveryAtCore(owner, selected).then(
        (result) => {
          settled = true;
          return { result };
        },
        (error) => {
          settled = true;
          return { error };
        }
      );
      try {
        // A failed open can enter producer cleanup, whose real close waits for this
        // posting hold. Observe that rejection before joining the whole producer.
        while (!publication.mock.calls.length && !settled && !upstreamOpenRejected)
          await nextTurn();
        expect(
          upstreamOpenFailure,
          'Actual selected Core open rejected before registration.'
        ).toBeUndefined();
        expect(publication).toHaveBeenCalledTimes(1);
        expect(settled).toBe(false);
        expect(registrationPosts()).toEqual([]);
        if (fault === 'credential-revoked') {
          const writer = openCoreDb(f.dataRoot);
          try {
            revokeOpenKitAccessTokenRecord(writer, token.tokenId);
          } finally {
            writer.sqlite.close();
          }
        } else if (fault === 'freeze-released') f.freeze.release();
        else {
          const writer = openCoreDb(f.dataRoot);
          try {
            // Change the actual Core lifecycle through its domain owners. This
            // adversarial current fact is not a public deletion/file-closure fixture.
            writer.sqlite
              .transaction(() => {
                const registry = getWorkspaceRegistryLifecycleFact(writer, workspaceId)!;
                const deleting = beginWorkspaceDeletion({
                  coreDb: writer,
                  workspaceId,
                  originalOwnerUserId: f.ownerId,
                  expectedRegistryRevision: registry.registryRevision,
                });
                completeWorkspaceDeletion({
                  coreDb: writer,
                  workspaceId,
                  originalOwnerUserId: f.ownerId,
                  expectedRegistryRevision: deleting.registryRevision,
                });
              })
              .immediate();
          } finally {
            writer.sqlite.close();
          }
          expected = tuple();
          expect(expected.control_executions).toEqual(before.control_executions);
          expect(expected.control_execution_steps).toEqual(before.control_execution_steps);
          expect(expected.workspace_registry).toContainEqual(
            expect.objectContaining({
              workspace_id: workspaceId,
              status: 'deleted',
            })
          );
        }
        release();
        release = () => {};
        expect(await command).toHaveProperty('error');
        expect(registrationPosts()).toHaveLength(fault === 'freeze-released' ? 0 : 1);
        expect(tuple()).toEqual(expected);
        expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
        expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
        expect(readRecoveryExecution(core, f.requestId)?.state).toBe('prepared');
      } finally {
        release();
        await command;
        opening.mockRestore();
        publication.mockRestore();
        posts.mockRestore();
      }
    },
    120_000
  );

  it.each(['descriptive-extensions', 'unknown-core'] as const)(
    'selected registration preserves retained report compatibility for %s before committing its result',
    async (shape) => {
      const f = await readmissionFixture(false, 'after-target-rename');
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
      // Retained-content fault/format specimen after genuine placement, following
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
      const client = getControlStoreWorkerClient();
      const publish = client.recoveryTargetRegistration.bind(client);
      let selectedCalls = 0;
      let nativeRefusal: unknown;
      const publication = vi
        .spyOn(client, 'recoveryTargetRegistration')
        .mockImplementation(async (...args) => {
          if (
            args[0] === `core:${coreDbPath(f.dataRoot)}` &&
            args[1].admissionId === f.requestId &&
            args[1].workspaceId === workspaceId
          ) {
            selectedCalls++;
            try {
              return await publish(...args);
            } catch (error) {
              nativeRefusal = error;
              throw error;
            }
          }
          return publish(...args);
        });
      onTestFinished(() => {
        try {
          expect(
            selectedCalls,
            'Selected registration must reach its real native method once.'
          ).toBe(1);
          if (shape === 'unknown-core')
            expect(nativeRefusal).toMatchObject({
              commit: 'not-committed',
              domain: {
                operation: 'recovery-target-registration',
                code: 'recovery-required',
                status: 409,
              },
            });
        } finally {
          publication.mockRestore();
        }
      });
      const before = readRecoveryExecution(f.owner.core, f.requestId)!;
      const tuple = () =>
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
          ].map((table) => [table, rows(coreDbPath(f.dataRoot), table)])
        );
      const original = tuple();
      const placed = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
      const selected = {
        dataRoot: f.dataRoot,
        workspaceId,
        selection: { kind: 'admission' as const, requestId: f.requestId },
      };
      f.owner.core.sqlite.pragma('query_only = ON');
      if (shape === 'unknown-core') {
        await expect(finishWorkspaceRecoveryAtCore(f.owner, selected)).rejects.toBeInstanceOf(
          Error
        );
        expect(tuple()).toEqual(original);
        expect(readRecoveryExecution(f.owner.core, f.requestId)).toEqual(before);
      } else {
        const result = await finishWorkspaceRecoveryAtCore(f.owner, selected);
        const expected = {
          ...before.proof.result,
          disposition: 'restored',
          droppedSourceMemberIds: [],
          nextAction: 'none',
        };
        expect(result).toEqual({ ...expected, command: 'finish', selection: selected.selection });
        const finished = readRecoveryExecution(f.owner.core, f.requestId)!;
        expect(finished).toMatchObject({ state: 'finished', revision: before.revision + 1 });
        expect(finished.proof).toEqual({ ...before.proof, result: expected });
        const committed = tuple();
        await expect(finishWorkspaceRecoveryAtCore(f.owner, selected)).resolves.toEqual(result);
        expect(tuple()).toEqual(committed);
      }
      expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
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
    const f = await readmissionFixture(false, 'after-target-rename', async (current, siblingId) => {
      const core = openCoreDb(current.dataRoot);
      try {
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
    });
    const core = f.owner.core;
    const corePath = coreDbPath(f.dataRoot);
    const tuple = () =>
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
        ].map((table) => [table, rows(corePath, table)])
      );
    const before = tuple();
    const prepared = readRecoveryExecution(core, f.requestId)!;
    const placed = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
    const sibling = inventoryRegularFiles(join(f.dataRoot, 'workspaces', f.sibling.id));
    core.sqlite.exec(`CREATE TRIGGER restore_terminal_failure
      BEFORE UPDATE OF phase ON control_executions WHEN NEW.definition_version='core-workspace-recovery/v1' AND OLD.phase='open' AND NEW.phase='closed' AND NEW.terminal_cause IS NULL
      BEGIN SELECT RAISE(ABORT, 'RESTORE_TERMINAL_FAULT'); END`);
    const selected = {
      dataRoot: f.dataRoot,
      workspaceId,
      selection: { kind: 'admission' as const, requestId: f.requestId },
    };
    await expect(finishWorkspaceRecoveryAtCore(f.owner, selected)).rejects.toBeInstanceOf(Error);
    expect(tuple()).toEqual(before);
    expect(readRecoveryExecution(core, f.requestId)).toEqual(prepared);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', f.sibling.id))).toEqual(sibling);
    expect(
      getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
    ).toBe(true);
    expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
    core.sqlite.exec('DROP TRIGGER restore_terminal_failure');
    core.sqlite.pragma('query_only = ON');
    const result = await finishWorkspaceRecoveryAtCore(f.owner, selected);
    expect(result).toMatchObject({
      disposition: 'restored',
      workspaceId,
      selection: selected.selection,
    });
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
    expect(committed.workspace_registry).toEqual(before.workspace_registry);
    expect(committed.workspace_members).toEqual(before.workspace_members);
    const finished = readRecoveryExecution(core, f.requestId)!;
    expect(finished).toMatchObject({ state: 'finished', revision: prepared.revision + 1 });
    expect(finished.proof.result).toMatchObject({ disposition: 'restored', workspaceId });
    await expect(finishWorkspaceRecoveryAtCore(f.owner, selected)).resolves.toEqual(result);
    expect(tuple()).toEqual(committed);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', f.sibling.id))).toEqual(sibling);
  }, 120_000);

  it('finishes the exact placed restore through the native Core owner with query-only Main', async () => {
    const f = await readmissionFixture(false, 'after-target-rename');
    const core = f.owner.core;
    const before = readRecoveryExecution(core, f.requestId)!;
    const corePath = coreDbPath(f.dataRoot);
    const registry = rows(corePath, 'workspace_registry');
    const members = rows(corePath, 'workspace_members');
    const sibling = rows(workspaceDbPath(f.dataRoot, f.sibling.id), 'control_workspaces');
    const placed = inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId));
    expect(before.state).toBe('prepared');
    expect(before.proof.result.disposition).toBe('quarantined');
    expect(existsSync(before.candidate_ref)).toBe(false);
    core.sqlite.pragma('query_only = ON');
    expect(() =>
      core.sqlite
        .prepare(
          `UPDATE control_executions SET revision=revision WHERE id IN (SELECT execution_id FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.requestId')=?)`
        )
        .run(f.requestId)
    ).toThrow(/readonly/i);
    const selection = { kind: 'admission' as const, requestId: f.requestId };
    const result = await finishWorkspaceRecoveryAtCore(f.owner, {
      dataRoot: f.dataRoot,
      workspaceId,
      selection,
    });
    expect(result).toMatchObject({
      command: 'finish',
      disposition: 'restored',
      workspaceId,
      selection,
      nextAction: 'none',
    });
    const finished = readRecoveryExecution(core, f.requestId)!;
    expect(finished).toMatchObject({
      admission_id: before.admission_id,
      workspace_id: workspaceId,
      state: 'finished',
      revision: before.revision + 1,
      candidate_ref: before.candidate_ref,
    });
    expect(finished.proof).toEqual({
      ...before.proof,
      result: {
        ...before.proof.result,
        disposition: 'restored',
        droppedSourceMemberIds: [],
        nextAction: 'none',
      },
    });
    expect(rows(corePath, 'workspace_registry')).toEqual(registry);
    expect(rows(corePath, 'workspace_members')).toEqual(members);
    expect(rows(workspaceDbPath(f.dataRoot, f.sibling.id), 'control_workspaces')).toEqual(sibling);
    expect(inventoryRegularFiles(join(f.dataRoot, 'workspaces', workspaceId))).toEqual(placed);
    expect(
      getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
    ).toBe(true);
    expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
    await expect(
      finishWorkspaceRecoveryAtCore(f.owner, { dataRoot: f.dataRoot, workspaceId, selection })
    ).resolves.toEqual(result);
    expect(readRecoveryExecution(core, f.requestId)).toEqual(finished);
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

  it.each(['before-target-rename', 'after-target-rename'] as const)(
    'readmission: selected abandon validates and reopens the preserved predecessor after %s',
    async (interruption) => {
      const f = await readmissionFixture(false, interruption);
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
    const f = await readmissionFixture(false, 'after-target-rename');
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

  it('readmission: opens only the validated finished target and preserves independent scope failures', async () => {
    const f = await readmissionFixture();
    const result = await admitWorkspaceBackupAtCore(f.owner, f.input);
    expect(result).toMatchObject({ disposition: 'restored', workspaceId });
    const finished = readRecoveryExecution(f.owner.core, f.requestId);
    expect(finished?.state).toBe('finished');
    expect(() => f.store.getWorkspace(workspaceId)).toThrow();
    await expect(f.store.createThread(workspaceId, 'Still closed')).rejects.toBeInstanceOf(Error);
    const siblingBefore = f.store.getWorkspace(f.sibling.id);
    const configBefore = f.runtimeConfigManager.current();
    expect(
      configBefore.workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config
        .workspace.name
    ).not.toBe('Current recovered configuration');
    const refusedSibling = allocateEntityId('ws');
    refuseScope(f.dataRoot, { scope: 'workspace', id: refusedSibling, check: 'database' });
    refuseScope(f.dataRoot, { scope: 'workspace', id: workspaceId, check: 'index' });
    const independent = scopeAdmissionFailures(f.dataRoot).filter(
      (failure) =>
        failure.scope !== 'workspace' || failure.id !== workspaceId || failure.check !== 'recovery'
    );
    let checkedAuthority = false;
    const activated = activateWorkspaceRecoveryAtCore(f.owner, {
      ...f.activation,
      currentAuthority: () => {
        checkedAuthority = true;
        expect(
          getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
        ).toBeNull();
        expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      },
    });
    expect(activated).toEqual(result);
    expect(checkedAuthority).toBe(true);
    expect(readRecoveryExecution(f.owner.core, f.requestId)).toEqual(finished);
    expect(scopeAdmissionFailures(f.dataRoot)).toEqual(independent);
    expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(true);
    // Same-Deployment Restore step 5 requires the restored authority, never the predecessor cache.
    expect(f.store.getWorkspace(workspaceId).id).toBe(workspaceId);
    expect(() => f.store.getThread(workspaceId, f.staleThread.id)).toThrow();
    expect(
      f.runtimeConfigManager
        .current()
        .workspaceConfigs.find((entry) => entry.workspaceId === workspaceId)?.config.workspace.name
    ).toBe('Current recovered configuration');
    expect(
      f.runtimeConfigManager
        .current()
        .workspaceConfigs.find((entry) => entry.workspaceId === f.sibling.id)
    ).toEqual(configBefore.workspaceConfigs.find((entry) => entry.workspaceId === f.sibling.id));
    expect(f.store.getWorkspace(f.sibling.id)).toEqual(siblingBefore);
    f.freeze.release();
    const ordinary = getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId);
    expect(ordinary).toBeTypeOf('function');
    ordinary!();
    await expect(
      f.store.createThread(workspaceId, 'Recovered target accepts fresh work')
    ).resolves.toMatchObject({ name: 'Recovered target accepts fresh work' });
    await expect(
      f.store.createThread(f.sibling.id, 'Sibling remains usable')
    ).resolves.toMatchObject({ name: 'Sibling remains usable' });
  }, 120_000);

  it('readmission: terminal placement cannot override stale ownership, lost authority or invalid target', async () => {
    const f = await readmissionFixture(true);
    const assertClosed = () => {
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, workspaceId)
      ).toBeNull();
      expect(() => f.store.getWorkspace(workspaceId)).toThrow();
    };
    expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow(
      WorkspaceRecoveryError
    );
    assertClosed();
    // A previous result cannot settle the later recovery which owns the resumed boot closure.
    expect(readRecoveryExecution(f.owner.core, f.priorRequestId!)?.state).toBe('finished');
    expect(() =>
      activateWorkspaceRecoveryAtCore(f.owner, { ...f.activation, requestId: f.priorRequestId! })
    ).toThrow(WorkspaceRecoveryError);
    assertClosed();
    const result = await admitWorkspaceBackupAtCore(f.owner, f.input);
    const finished = readRecoveryExecution(f.owner.core, f.requestId);
    expect(result.disposition).toBe('restored');
    expect(() =>
      activateWorkspaceRecoveryAtCore(f.owner, {
        ...f.activation,
        runtimeConfigManager: f.foreignRuntimeConfigManager!,
      })
    ).toThrow(WorkspaceRecoveryError);
    assertClosed();
    expect(() =>
      activateWorkspaceRecoveryAtCore(f.owner, { ...f.activation, requestId: randomUUID() })
    ).toThrow(WorkspaceRecoveryError);
    const foreign = getControlStoreWorkerClient().tryFreezeWorkspace(
      join(f.dataRoot, 'foreign-native-scope'),
      workspaceId,
      () => []
    );
    if (foreign.status !== 'frozen') throw new Error('Expected the independent foreign freeze.');
    try {
      expect(() =>
        activateWorkspaceRecoveryAtCore({ ...f.owner, native: { freeze: foreign } }, f.activation)
      ).toThrow(WorkspaceRecoveryError);
    } finally {
      foreign.release();
    }
    expect(() =>
      activateWorkspaceRecoveryAtCore(f.owner, {
        ...f.activation,
        currentAuthority: () => {
          throw new Error('Current administrator authority was revoked.');
        },
      })
    ).toThrow();
    assertClosed();
    // Same-Deployment Restore step 5 requires an authoritative open, not just valid config.
    const native = new Database(workspaceDbPath(f.dataRoot, workspaceId), { fileMustExist: true });
    const retainedThread = native
      .prepare('SELECT record_json FROM control_threads WHERE id=?')
      .pluck()
      .get(DEMO_THREAD_ID) as string;
    expect(JSON.parse(retainedThread)).toMatchObject({ id: DEMO_THREAD_ID });
    try {
      native
        .prepare('UPDATE control_threads SET record_json=? WHERE id=?')
        .run('{}', DEMO_THREAD_ID);
      expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow();
      assertClosed();
    } finally {
      native
        .prepare('UPDATE control_threads SET record_json=? WHERE id=?')
        .run(retainedThread, DEMO_THREAD_ID);
      native.close();
    }
    const config = readFileSync(f.configPath);
    writeFileSync(f.configPath, '{ invalid restored config');
    expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow();
    expect(readFileSync(f.configPath, 'utf8')).toBe('{ invalid restored config');
    assertClosed();
    writeFileSync(f.configPath, config);
    refuseScope(f.dataRoot, { scope: 'workspace', id: workspaceId, check: 'retired' });
    expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow();
    expect(scopeAdmissionFailures(f.dataRoot)).toContainEqual({
      scope: 'workspace',
      id: workspaceId,
      check: 'retired',
    });
    f.freeze.release();
    expect(() => activateWorkspaceRecoveryAtCore(f.owner, f.activation)).toThrow();
    assertClosed();
    expect(readRecoveryExecution(f.owner.core, f.requestId)).toEqual(finished);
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
      let reachedPlacement = false;
      let capacityChecksBeforePlacement = 0;
      let ordinary: Promise<unknown> | undefined;
      await expect(
        admitWorkspaceBackupAtCore(owner, input, {
          atBoundary: (point) => {
            if (point !== 'before-target-rename') return;
            reachedPlacement = true;
            capacityChecksBeforePlacement = preparedCapacityChecks;
            ordinary = f.store
              .createThread(workspaceId, 'Ordinary mutation remains frozen')
              .catch((error: unknown) => error);
            throw new Error('Stop admitted preparation before canonical placement.');
          },
        })
      ).rejects.toBeInstanceOf(Error);
      expect(reachedPlacement).toBe(true);
      expect(capacityChecksBeforePlacement).toBeGreaterThan(0);
      expect(await ordinary).toMatchObject({ code: 'workspace_frozen' });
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
    let reachedPlacement = false;
    await expect(
      admitWorkspaceBackup(
        {
          command: 'restore',
          dataRoot: f.dataRoot,
          bundleRoot: f.bundleRoot,
          workspaceId,
          requestId: f.requestId,
          acknowledgeLostSafety: false,
          expectedRelease: f.manifest.release,
        },
        {
          atBoundary: (point) => {
            if (point !== 'before-target-rename') return;
            reachedPlacement = true;
            throw new Error('Interrupt a real prepared recovery before canonical placement.');
          },
        }
      )
    ).rejects.toMatchObject({ code: 'recovery-required' });
    expect(reachedPlacement).toBe(true);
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
    let reachedPlacement = false;
    await expect(
      admitWorkspaceBackup(
        {
          command: 'restore',
          dataRoot: f.dataRoot,
          bundleRoot: f.bundleRoot,
          workspaceId,
          requestId: f.requestId,
          acknowledgeLostSafety: false,
          expectedRelease: f.manifest.release,
        },
        {
          atBoundary: (point) => {
            if (point === 'before-target-rename') {
              reachedPlacement = true;
              throw new Error('Stop the valid private candidate before placement.');
            }
          },
        }
      )
    ).rejects.toMatchObject({ code: 'recovery-required' });
    expect(reachedPlacement).toBe(true);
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
    await refuses(f, 'recovery-required');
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
    await refuses(f, 'recovery-required');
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
    await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({
      disposition: 'restored',
      workspaceId,
    });
    // COORD07:1x: retained readers close while the final path still names the predecessor.
    expect(reader.open).toBe(false);
    if (wasRetained) expect(closedAt).toEqual({ dev: original.dev, ino: original.ino });
    const replacement = statSync(dbPath);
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
    expect(rows(dbPath, 'control_turns')).toHaveLength(beforeTurns.length);
    expect(rows(dbPath, 'pending_requests')).toEqual([]);
    expect(rows(dbPath, 'control_executions')).toEqual([]);
    expect(rows(coreDbPath(f.dataRoot), 'scheduler_admission_entries')).toEqual(beforeAdmissions);
    expect(rows(coreDbPath(f.dataRoot), 'scheduler_execution_attempts')).toEqual(beforeAttempts);
    // Restore step 4 retains uncertain effects as unknown and closes captured protection without replay.
    expect(rows(dbPath, 'capability_calls')).toEqual([
      expect.objectContaining({
        call_id: f.capturedCallId,
        status: 'unknown',
        error_code: 'capability_call_recovered_after_restart',
      }),
    ]);
    expect(rows(dbPath, 'workspace_capture_records')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capture_id: f.capturedCaptureId, state: 'finished' }),
      ])
    );
    expect(rows(dbPath, 'audit_events')).toEqual(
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
      // Enumerate only this finite fixture tree; recovery decides predecessor placement.
      const databasePaths = () =>
        readdirSync(f.root, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name === 'workspace.sqlite')
          .map((entry) => join(entry.parentPath, entry.name));
      const databasePathsBefore = new Set(databasePaths());
      const canonicalRootsBefore = readdirSync(join(f.dataRoot, 'workspaces')).sort();
      const originalWorkspaceBytes = sha(readFileSync(workspaceDbPath(f.dataRoot, workspaceId)));
      await expect(runCli(f.argv, () => {}, f)).resolves.toMatchObject({ disposition: 'restored' });
      const predecessors = databasePaths()
        .filter((path) => !databasePathsBefore.has(path))
        .filter((path) =>
          rows(path, 'control_workspaces').some(
            (row) =>
              typeof row === 'object' && row !== null && 'id' in row && row.id === workspaceId
          )
        );
      expect(predecessors).toHaveLength(1);
      const predecessorDb = predecessors[0]!;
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
    },
    120_000
  );

  it('WM 377–381: current registry, membership, grants, restrictions, holds and expiry win over backup state', async () => {
    const f = await fixture();
    const core = openCoreDb(f.dataRoot);
    revokeOpenKitAccessTokenRecord(core, f.credential.tokenId);
    const currentOwner = allocateEntityId('usr');
    const changedAt = new Date().toISOString();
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
    const current = Object.fromEntries(
      ['workspace_registry', 'workspace_members', 'openkit_access_tokens'].map((table) => [
        table,
        rows(coreDbPath(f.dataRoot), table),
      ])
    );
    const safety = rows(workspaceDbPath(f.dataRoot, workspaceId), 'evidence_bundles');
    const output: string[] = [];
    // The public CLI accepts a relative root with the same current-safety obligations.
    const relativeRoot = relative(process.cwd(), f.dataRoot);
    const argv = f.argv.map((value) => (value === f.dataRoot ? relativeRoot : value));
    const promise = runCli(argv, (line) => output.push(line), f);
    await expect(promise).resolves.toMatchObject({
      command: 'restore',
      disposition: 'restored',
      workspaceId,
      restrictedRecovery: false,
      capture: { backupId: f.manifest.backupId, sourceDeploymentId: f.manifest.sourceDeploymentId },
    });
    const report = await promise;
    for (const [table, expected] of Object.entries(current))
      expect(rows(coreDbPath(f.dataRoot), table)).toEqual(expected);
    expect(rows(workspaceDbPath(f.dataRoot, workspaceId), 'evidence_bundles')).toEqual(safety);
    expect(readFileSync(configPath)).toEqual(configBytes);
    expect(
      WorkspaceConfigSchema.parse(parseJsoncObject(readFileSync(configPath, 'utf8'))).workspace
        .policy?.mediation
    ).toEqual(policy);
    expect(readWorkspaceResourceCatalog(f.dataRoot, workspaceId)).toEqual(currentCatalog);
    expect(output.map((line) => JSON.parse(line))).toEqual([report]);
    expect(output.join('')).not.toContain(f.root);
  }, 120_000);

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
    rmSync(workspaceDbPath(f.dataRoot, workspaceId));
    await refuses(f, 'safety-unproved');
    expect(existsSync(workspaceDbPath(f.dataRoot, workspaceId))).toBe(false);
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
    ).resolves.toMatchObject({
      command: 'inspect',
      disposition: 'quarantined',
      workspaceId,
      selection: { kind: 'admission', requestId: f.requestId },
    });
  }, 120_000);

  it('WM 385–387: acknowledged restricted recovery records the exact backup and bounded loss window', async () => {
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
      status: 'active',
      scheduledAt: instant,
    });
    core.sqlite.close();
    rmSync(workspaceDbPath(f.dataRoot, workspaceId));
    const before = Date.now();
    const promise = runCli([...f.argv, '--acknowledge-lost-safety'], () => {}, f);
    await expect(promise).resolves.toMatchObject({
      disposition: 'restored',
      workspaceId,
      restrictedRecovery: {
        backupId: f.manifest.backupId,
        captureStartedAt: f.manifest.capture.startedAt,
      },
    });
    const report = await promise;
    expect(report.restrictedRecovery).not.toBe(false);
    if (report.restrictedRecovery === false)
      throw new Error('Restricted recovery was not reported.');
    expect(Date.parse(report.restrictedRecovery.lossDetectedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(report.restrictedRecovery.lossDetectedAt)).toBeLessThanOrEqual(Date.now());
    expect(rows(coreDbPath(f.dataRoot), 'recurring_schedules')).toEqual([
      expect.objectContaining({ id: schedule.id, status: 'paused', next_scheduled_at: null }),
    ]);
    expect(await f.inspectChannel()).toMatchObject({ status: 'unavailable' });
    const audit = rows(workspaceDbPath(f.dataRoot, workspaceId), 'audit_events');
    expect(
      audit.some(
        (row) =>
          JSON.stringify(row).includes(f.manifest.backupId) &&
          JSON.stringify(row).includes(
            report.restrictedRecovery === false ? '' : report.restrictedRecovery.captureStartedAt
          )
      )
    ).toBe(true);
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

// Same-Deployment Restore requires current authority and an authoritative open before serving.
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
      const report = await admitWorkspaceBackupAtCore(owner, f.input);
      expect(report).toMatchObject({ disposition: 'restored', workspaceId });
      const finished = readRecoveryExecution(core, f.requestId);
      expect(finished?.state).toBe('finished');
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
        expect(readRecoveryExecution(core, f.requestId)).toEqual(finished);
        expect(scopeAdmissionFailures(f.dataRoot)).toEqual(failures);
        expect(f.store.getWorkspace(f.sibling.id)).toEqual(sibling);

        if (fault === 'revoked-credential') revokeOpenKitAccessTokenRecord(core, token.tokenId);
        if (fault === 'released-freeze') f.freeze.release();
        replyReleased = true;
        releaseInspect();
        const result = await outcome;
        expect(settled).toBe(true);
        expect(readRecoveryExecution(core, f.requestId)).toEqual(finished);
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
          expect(() => f.store.getThread(workspaceId, f.staleThread.id)).toThrow();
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
function q05IntegrityOrder(gate: Int32Array) {
  const order = Atomics.add(gate, 3, 1) + 1;
  Atomics.compareExchange(gate, 4, 0, order);
  return order;
}

/** Observes source handles and independently byte-bound private inspections without requiring either strategy. */
function q05ObserveMain(
  inspectedPath: string,
  inspectInode: string,
  probeWrite: boolean,
  gate: Int32Array
) {
  const source = q05InputBinding(inspectedPath)!;
  expect(source.inode).toBe(inspectInode);
  const connections = new Map<
    Database.Database,
    {
      path: string;
      inode: string;
      readonly: boolean;
      firstEdge: string;
      queryOnlyAtClose?: number;
      physicallyClosed?: boolean;
    }
  >();
  const inspections: {
    path: string;
    inode: string;
    readonly: boolean;
    queryOnly: number;
    inTransaction: boolean;
    order?: number;
    result?: unknown;
    protectedUpdate?: { allowed: boolean; code: string | null; rolledBack: boolean };
  }[] = [];
  const privateInspections: {
    path: string;
    inode: string;
    beforeConstructor: Q05InputBinding;
    sourceBeforeIntegrity: Q05InputBinding;
    readonly: boolean;
    queryOnly: number;
    inTransaction: boolean;
    order: number;
    result: unknown;
  }[] = [];
  let privateBindings = new WeakMap<Database.Database, Q05InputBinding>();
  let active = false,
    calibrating = false,
    calibratingPrivate = false,
    probing = false;
  let calibrationConstructors = 0,
    calibrationIntegrity = 0,
    privateCalibrationConstructors = 0,
    privateCalibrationIntegrity = 0;
  const pragma = Database.prototype.pragma,
    prepare = Database.prototype.prepare,
    execute = Database.prototype.exec,
    close = Database.prototype.close;
  const sourceStillExact = () => {
    const current = q05InputBinding(inspectedPath);
    return current?.inode === inspectInode && q05SameInputs(current.inputs, source.inputs);
  };
  const note = (sqlite: Database.Database, edge: string) => {
    if (!active || probing || !isMainThread || !sqlite.open || !existsSync(sqlite.name)) return;
    const file = statSync(sqlite.name),
      inode = `${file.dev}:${file.ino}`;
    if (inode !== inspectInode) return;
    if (!connections.has(sqlite))
      connections.set(sqlite, {
        path: sqlite.name,
        inode,
        readonly: sqlite.readonly,
        firstEdge: edge,
      });
    return connections.get(sqlite);
  };
  recoveryInspectionObservation.beforeConstruct = (path) => {
    if ((!active && !calibratingPrivate) || typeof path !== 'string') return undefined;
    const binding = q05InputBinding(path);
    if (
      !binding ||
      binding.inode === inspectInode ||
      !q05SameInputs(binding.inputs, source.inputs) ||
      !sourceStillExact()
    )
      return undefined;
    return binding;
  };
  recoveryInspectionObservation.onConstruct = (sqlite, before) => {
    if (calibrating && sqlite.name === ':memory:') calibrationConstructors += 1;
    if (before) {
      const current = q05InputBinding(sqlite.name);
      if (current?.inode !== before.inode)
        throw new Error('Q05 private inspection constructor binding changed.');
      privateBindings.set(sqlite, before);
      if (calibratingPrivate) privateCalibrationConstructors += 1;
    }
    note(sqlite, 'constructor');
  };
  const pragmaObservation = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (
    this: Database.Database,
    ...args: Parameters<Database.Database['pragma']>
  ) {
    const observed = note(this, 'pragma'),
      integrity = /^integrity_check(?:\s|$)/i.test(args[0]);
    if (calibrating && this.name === ':memory:' && integrity) calibrationIntegrity += 1;
    const inspection =
      observed && integrity
        ? ({
            path: observed.path,
            inode: observed.inode,
            readonly: this.readonly,
            queryOnly: Number(pragma.call(this, 'query_only', { simple: true })),
            inTransaction: this.inTransaction,
          } as (typeof inspections)[number])
        : undefined;
    if (inspection && probeWrite && !inspection.inTransaction) {
      probing = true;
      let allowed = false,
        code: string | null = null,
        rolledBack = false;
      try {
        execute.call(this, 'SAVEPOINT q05_inspection_capability');
        try {
          prepare
            .call(this, 'UPDATE control_workspaces SET revision=revision WHERE id=?')
            .run(workspaceId);
          allowed = true;
        } catch (error) {
          code = (error as { code?: string }).code ?? 'unknown';
        } finally {
          execute.call(
            this,
            'ROLLBACK TO q05_inspection_capability; RELEASE q05_inspection_capability'
          );
          rolledBack = !this.inTransaction;
        }
      } finally {
        probing = false;
      }
      inspection.protectedUpdate = { allowed, code, rolledBack };
    }
    const privateBinding = integrity ? privateBindings.get(this) : undefined;
    const sourceBeforeIntegrity = privateBinding ? q05InputBinding(inspectedPath) : undefined;
    const result = pragma.apply(this, args);
    if (inspection) {
      inspection.result = result;
      if (result === 'ok') inspection.order = q05IntegrityOrder(gate);
      inspections.push(inspection);
    }
    if (privateBinding && integrity) {
      expect(sourceBeforeIntegrity).toEqual(source);
      expect(q05InputBinding(this.name)?.inode).toBe(privateBinding.inode);
      expect(result).toBe('ok');
      if (calibratingPrivate) privateCalibrationIntegrity += 1;
      else if (active)
        privateInspections.push({
          path: this.name,
          inode: privateBinding.inode,
          beforeConstructor: privateBinding,
          sourceBeforeIntegrity: sourceBeforeIntegrity!,
          readonly: this.readonly,
          queryOnly: Number(pragma.call(this, 'query_only', { simple: true })),
          inTransaction: this.inTransaction,
          order: q05IntegrityOrder(gate),
          result,
        });
    }
    return result;
  });
  const prepareObservation = vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (
    this: Database.Database,
    ...args: Parameters<Database.Database['prepare']>
  ) {
    note(this, 'prepare');
    return prepare.apply(this, args);
  });
  const executeObservation = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (
    this: Database.Database,
    ...args: Parameters<Database.Database['exec']>
  ) {
    note(this, 'exec');
    return execute.apply(this, args);
  });
  const closeObservation = vi.spyOn(Database.prototype, 'close').mockImplementation(function (
    this: Database.Database,
    ...args: Parameters<Database.Database['close']>
  ) {
    const observed = note(this, 'close');
    if (observed)
      observed.queryOnlyAtClose = Number(pragma.call(this, 'query_only', { simple: true }));
    const result = close.apply(this, args);
    if (observed) observed.physicallyClosed = !this.open;
    return result;
  });
  return {
    connections,
    inspections,
    privateInspections,
    source,
    async calibrate(root: string) {
      calibrating = true;
      try {
        const calibration = new Database(':memory:');
        try {
          expect(calibration.pragma('integrity_check', { simple: true })).toBe('ok');
        } finally {
          calibration.close();
        }
        expect(calibrationConstructors).toBe(1);
        expect(calibrationIntegrity).toBe(1);
      } finally {
        calibrating = false;
      }
      const scratch = mkdtempSync(join(root, 'q05-private-inspection-calibration-'));
      calibratingPrivate = true;
      try {
        for (const [index, fullIntegrity] of [true, false].entries()) {
          const path = join(scratch, `independent-${index}`);
          for (const suffix of ['', '-wal', '-journal']) {
            const file = source.inputs[suffix];
            if (file)
              await copyFileForCut({
                sourcePath: inspectedPath + suffix,
                destinationPath: path + suffix,
                maxBytes: file.bytes,
                mode: 0o600,
              });
          }
          const db = openRecoveryDatabase(path);
          try {
            if (fullIntegrity) expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
          } finally {
            db.close();
          }
          expect(privateCalibrationConstructors).toBe(index + 1);
          // A constructor-only byte-identical copy is not an integrity witness.
          expect(privateCalibrationIntegrity).toBe(1);
        }
      } finally {
        calibratingPrivate = false;
        privateBindings = new WeakMap();
        rmSync(scratch, { recursive: true, force: true });
      }
      expect(inspections).toEqual([]);
      expect(privateInspections).toEqual([]);
      expect(connections.size).toBe(0);
      expect(Atomics.load(gate, 4)).toBe(0);
    },
    start() {
      active = true;
    },
    stop() {
      active = false;
    },
    calibration() {
      return {
        constructors: calibrationConstructors,
        integrity: calibrationIntegrity,
        privateConstructors: privateCalibrationConstructors,
        privateIntegrity: privateCalibrationIntegrity,
        constructorOnlyContribution: 0,
      };
    },
    restore() {
      active = false;
      recoveryInspectionObservation.beforeConstruct = undefined;
      recoveryInspectionObservation.onConstruct = undefined;
      pragmaObservation.mockRestore();
      prepareObservation.mockRestore();
      executeObservation.mockRestore();
      closeObservation.mockRestore();
    },
  };
}

describe('Q05 live selected recovery inspection policy', () => {
  it.each(['before-target-rename', 'after-target-rename'] as const)(
    'Q05 reaches the real live finish after %s and preserves its exact retained result',
    async (interruption) => {
      expect(isMainThread).toBe(true);
      const f = await readmissionFixture(false, interruption);
      // The existing fixture has a genuine prepared admission and native live freeze.
      // Restart only its physical native hosts, as the existing lost-reply case does.
      await shutdownControlStoreWorkerClient();
      const core = f.owner.core;
      const before = readRecoveryExecution(core, f.requestId)!;
      const canonical = workspaceDbPath(f.dataRoot, workspaceId);
      const placed = interruption === 'after-target-rename';
      const selectedRoot = existsSync(before.candidate_ref)
        ? before.candidate_ref
        : join(f.dataRoot, 'workspaces', workspaceId);
      const selectedPath = join(selectedRoot, 'db/workspace.sqlite');
      const selectedStat = statSync(selectedPath);
      const selectedInode = `${selectedStat.dev}:${selectedStat.ino}`;
      const canonicalBefore = statSync(canonical);
      const canonicalBeforeInode = `${canonicalBefore.dev}:${canonicalBefore.ino}`;
      expect(before.state).toBe('prepared');
      expect(before.proof.result.disposition).toBe('quarantined');
      expect(existsSync(before.candidate_ref)).toBe(!placed);
      expect(selectedPath === canonical).toBe(placed);
      expect(selectedInode === canonicalBeforeInode).toBe(placed);
      expect(
        getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
      ).toBe(true);
      expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
      const retained = q05RetainedRows(f.root, selectedPath, 'selected-before');
      const predecessor = !placed
        ? q05RetainedRows(f.root, canonical, 'predecessor-before')
        : undefined;
      const registry = rows(coreDbPath(f.dataRoot), 'workspace_registry');
      const members = rows(coreDbPath(f.dataRoot), 'workspace_members');
      const sibling = rows(workspaceDbPath(f.dataRoot, f.sibling.id), 'control_workspaces');
      core.sqlite.pragma('query_only = ON');
      expect(() =>
        core.sqlite
          .prepare(
            `UPDATE control_executions SET revision=revision WHERE id IN (SELECT execution_id FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.requestId')=?)`
          )
          .run(f.requestId)
      ).toThrow(/readonly/i);
      const gate = new Int32Array(new SharedArrayBuffer(24));
      recoveryInspectionObservation.posts = [];
      recoveryInspectionObservation.replies = [];
      recoveryInspectionObservation.shutdownReplies = [];
      recoveryInspectionObservation.workerEntries = 0;
      recoveryInspectionObservation.privateNative = [];
      recoveryInspectionObservation.boundaries = [];
      recoveryInspectionObservation.native = {
        corePath: coreDbPath(f.dataRoot),
        inspectedPath: selectedPath,
        inspectedInode: selectedInode,
        inputs: q05InputBinding(selectedPath)!.inputs,
        admissionId: f.requestId,
        workspaceId,
        gate: gate.buffer as SharedArrayBuffer,
      };
      const main = q05ObserveMain(selectedPath, selectedInode, placed, gate);
      let authorityChecks = 0;
      let completed = false;
      let nativeRegistrationVerified = false;
      let retainedRowsVerified = false;
      try {
        await main.calibrate(f.root);
        const owner = {
          ...f.owner,
          currentAuthority: () => {
            authorityChecks += 1;
            // Match the live recovery fixture's actual Kernel administrator operation.
            requireAdministratorOperation(core, f.owner.actor, 'api.call');
          },
        };
        const selection = { kind: 'admission' as const, requestId: f.requestId };
        main.start();
        let result: Awaited<ReturnType<typeof finishWorkspaceRecoveryAtCore>>;
        try {
          // This is the admitted live interface, never finishWorkspaceRecovery/CLI.
          result = await finishWorkspaceRecoveryAtCore(
            owner,
            {
              dataRoot: f.dataRoot,
              workspaceId,
              selection,
              expectedRelease: f.manifest.release,
            },
            {
              atBoundary: (point) => {
                if (point === 'before-target-rename')
                  recoveryInspectionObservation.boundaries.push({
                    edge: point,
                    order: Atomics.add(gate, 3, 1) + 1,
                    integrityOrder: Atomics.load(gate, 4),
                  });
              },
            }
          );
        } finally {
          main.stop();
        }
        completed = true;
        expect(authorityChecks).toBeGreaterThan(0);
        expect(result).toMatchObject({
          command: 'finish',
          disposition: 'restored',
          workspaceId,
          selection,
          nextAction: 'none',
        });
        const finished = readRecoveryExecution(core, f.requestId)!;
        expect(finished).toMatchObject({
          admission_id: before.admission_id,
          workspace_id: workspaceId,
          state: 'finished',
          revision: before.revision + 1,
          candidate_ref: before.candidate_ref,
        });
        expect(finished.proof).toEqual({
          ...before.proof,
          result: {
            ...before.proof.result,
            disposition: 'restored',
            droppedSourceMemberIds: [],
            nextAction: 'none',
          },
        });
        expect(existsSync(before.candidate_ref)).toBe(false);
        const canonicalAfter = statSync(canonical);
        expect(`${canonicalAfter.dev}:${canonicalAfter.ino}`).toBe(selectedInode);
        expect(q05RetainedRows(f.root, canonical, 'selected-after')).toEqual(retained);
        if (predecessor)
          expect(
            q05RetainedRows(
              f.root,
              join(workspaceRecoveryPredecessorRoot(finished), 'db/workspace.sqlite'),
              'predecessor-after'
            )
          ).toEqual(predecessor);
        expect(rows(coreDbPath(f.dataRoot), 'workspace_registry')).toEqual(registry);
        expect(rows(coreDbPath(f.dataRoot), 'workspace_members')).toEqual(members);
        expect(rows(workspaceDbPath(f.dataRoot, f.sibling.id), 'control_workspaces')).toEqual(
          sibling
        );
        retainedRowsVerified = true;
        expect(
          getControlStoreWorkerClient().ownsWorkspaceFreeze(f.dataRoot, workspaceId, f.freeze)
        ).toBe(true);
        expect(isScopeAdmitted(f.dataRoot, 'workspace', workspaceId)).toBe(false);
        expect(recoveryInspectionObservation.posts).toHaveLength(1);
        expect(recoveryInspectionObservation.replies).toEqual([
          {
            id: recoveryInspectionObservation.posts[0]!.id,
            status: 'ok',
            operation: 'recovery-target-registration',
          },
        ]);
        expect(Atomics.load(gate, 1)).toBeGreaterThan(0);
        expect(Atomics.load(gate, 2)).toBe(2);
        expect(recoveryInspectionObservation.workerEntries).toBeGreaterThan(0);
        nativeRegistrationVerified = true;
        // Original integrity cannot disappear merely to remove its Main constructor.
        // A future native inspection can supply this witness without a Main handle.
        expect(
          main.inspections.length +
            Atomics.load(gate, 0) +
            main.privateInspections.length +
            Atomics.load(gate, 5)
        ).toBeGreaterThan(0);
        expect(recoveryInspectionObservation.privateNative).toHaveLength(Atomics.load(gate, 5));
        for (const inspection of [
          ...main.privateInspections,
          ...recoveryInspectionObservation.privateNative,
        ]) {
          expect(inspection.inode).not.toBe(selectedInode);
          expect(inspection.beforeConstructor.inode).toBe(inspection.inode);
          expect(inspection.beforeConstructor.inputs).toEqual(main.source.inputs);
          expect(inspection.sourceBeforeIntegrity).toEqual(main.source);
          expect(inspection.result).toBe('ok');
          expect(inspection.inTransaction).toBe(false);
          expect(inspection.order).toBeGreaterThan(0);
        }
        expect(recoveryInspectionObservation.boundaries.map((boundary) => boundary.edge)).toEqual(
          placed ? ['registration-post'] : ['before-target-rename', 'registration-post']
        );
        for (const boundary of recoveryInspectionObservation.boundaries) {
          expect(boundary.integrityOrder).toBeGreaterThan(0);
          expect(boundary.integrityOrder).toBeLessThan(boundary.order);
        }
        for (const inspection of main.inspections) {
          expect(inspection.inode).toBe(selectedInode);
          expect(inspection.result).toBe('ok');
          expect(inspection.inTransaction).toBe(false);
          if (inspection.protectedUpdate) expect(inspection.protectedUpdate.rolledBack).toBe(true);
        }
        await expect(
          finishWorkspaceRecoveryAtCore(owner, {
            dataRoot: f.dataRoot,
            workspaceId,
            selection,
            expectedRelease: f.manifest.release,
          })
        ).resolves.toEqual(result);
        expect(readRecoveryExecution(core, f.requestId)).toEqual(finished);
        expect(recoveryInspectionObservation.posts).toHaveLength(1);
      } finally {
        main.stop();
        await shutdownControlStoreWorkerClient();
        console.log(
          'Q05_ORACLE ' +
            JSON.stringify({
              interruption,
              placed,
              selectedPath,
              selectedInode,
              canonical,
              canonicalBeforeInode,
              preparedAdmissionId: before.admission_id,
              actualLiveNativeOwner: true,
              authorityChecks,
              completed,
              retainedRowsVerified,
              nativeRegistrationVerified,
              calibration: main.calibration(),
              mainConnections: [...main.connections.values()],
              mainInspections: main.inspections,
              exactSelectedInputs: main.source,
              privateMainInspections: main.privateInspections,
              privateNativeInspections: recoveryInspectionObservation.privateNative,
              integrityOrdering: recoveryInspectionObservation.boundaries,
              firstIntegrityOrder: Atomics.load(gate, 4),
              nativeIntegrity: Atomics.load(gate, 0),
              nativeRegistrationCommits: Atomics.load(gate, 1),
              nativeSynchronous: Atomics.load(gate, 2),
              posts: recoveryInspectionObservation.posts,
              replies: recoveryInspectionObservation.replies,
              realShutdownReplies: recoveryInspectionObservation.shutdownReplies,
            })
        );
        main.restore();
        recoveryInspectionObservation.native = undefined;
      }
      expect(recoveryInspectionObservation.shutdownReplies.length).toBeGreaterThan(0);
      if (placed) {
        // Core Storage SQLite Layers: no writable Main handle on a published database.
        // Empty Main observations are valid only with the preceding real integrity,
        // native FULL/reply, canonical-inode and retained-result witnesses.
        expect(
          [...main.connections.values()].filter((connection) => !connection.readonly),
          'Q05 canonical published Workspace must not acquire a writable Main inspection handle'
        ).toEqual([]);
        expect(
          main.inspections.map(({ readonly, queryOnly }) => ({ readonly, queryOnly }))
        ).toEqual(main.inspections.map(() => ({ readonly: true, queryOnly: 1 })));
        for (const connection of main.connections.values()) {
          expect(connection.queryOnlyAtClose).toBe(1);
          expect(connection.physicallyClosed).toBe(true);
        }
      }
    },
    120_000
  );
});

it('S4P FIX-2 closes a cold canonical restore source only for its current prepared request', async () => {
  const f = await fixture();
  await expect(
    admitWorkspaceBackup(
      {
        command: 'restore',
        dataRoot: f.dataRoot,
        bundleRoot: f.bundleRoot,
        workspaceId,
        requestId: f.requestId,
        acknowledgeLostSafety: false,
        expectedRelease: f.manifest.release,
      },
      {
        atBoundary: (point) => {
          if (point === 'before-target-rename')
            throw new Error('Retain prepared restore before placement.');
        },
      }
    )
  ).rejects.toMatchObject({ code: 'recovery-required' });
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
