// openkit-test-platform: posix
/** W4/W5: an existing snapshot pin finishes during archive; a distinct pin stays absent. */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createOperationInvocation,
  type OperationInvocationDependencies,
} from '../operation-composition.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { getWorkspaceRegistryLifecycleFact } from '../workspace-sharing.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { observeCoreWriteEntry } from './core-write-test-points.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import {
  createWorkspaceBackup,
  readBlockers,
  WORKSPACE_BACKUP_POLICY,
} from './workspace-backup.js';
import { inspectCapture } from './workspace-capture-protection.js';
import { bindWorkspaceCapturePinOwner } from './workspace-recovery-journal.js';

const workspaceId = DEMO_WORKSPACE_ID;
const release = {
  version: '0.1.0-archiving-pin',
  buildId: 'archiving-existing-pin-finish',
};

/** Pauses the capture worker on the first open of the retained immutable object. */
const pauseProbe = vi.hoisted(() => ({
  gate: undefined as SharedArrayBuffer | undefined,
  sourcePath: undefined as string | undefined,
  entered: undefined as (() => void) | undefined,
}));

vi.mock('node:worker_threads', async (load) => {
  const actual = await load<typeof import('node:worker_threads')>();
  return {
    ...actual,
    Worker: class extends actual.Worker {
      constructor(filename: string | URL, options?: import('node:worker_threads').WorkerOptions) {
        const holdCopy =
          String(filename).includes('workspace-backup-worker') &&
          pauseProbe.gate !== undefined &&
          pauseProbe.sourcePath !== undefined;
        if (!holdCopy) {
          super(filename, options);
          return;
        }
        const prelude = `
          const { parentPort, workerData } = require('node:worker_threads');
          const oracleGate = new Int32Array(workerData.__pinPauseGate);
          delete workerData.__pinPauseGate;
          const fs = require('node:fs');
          const selected = ${JSON.stringify(pauseProbe.sourcePath)};
          const post = parentPort.postMessage.bind(parentPort);
          const open = fs.promises.open;
          let held = false;
          fs.promises.open = async function(...args) {
            const file = await open.apply(this, args);
            if (!held) {
              let path = '';
              try { path = fs.realpathSync('/proc/self/fd/' + file.fd); } catch { path = ''; }
              if (path === selected) {
                held = true;
                post({ __pinPause: true });
                Atomics.wait(oracleGate, 0, 0);
              }
            }
            return file;
          };
          require('node:module').syncBuiltinESMExports();
        `;
        const entry = options?.eval
          ? String(filename)
          : `import(${JSON.stringify(String(filename))});`;
        super(prelude + entry, {
          ...options,
          eval: true,
          workerData: { ...options?.workerData, __pinPauseGate: pauseProbe.gate },
        });
      }

      override emit(event: string | symbol, ...args: unknown[]): boolean {
        const message = args[0];
        if (
          event === 'message' &&
          message !== null &&
          typeof message === 'object' &&
          '__pinPause' in message
        ) {
          pauseProbe.entered?.();
          return true;
        }
        return super.emit(event, ...args);
      }
    },
  };
});

const roots: string[] = [];
const handles: { sqlite: { open: boolean; close(): void } }[] = [];

afterEach(async () => {
  if (pauseProbe.gate) {
    const gate = new Int32Array(pauseProbe.gate);
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  }
  pauseProbe.gate = undefined;
  pauseProbe.sourcePath = undefined;
  pauseProbe.entered = undefined;
  vi.restoreAllMocks();
  await shutdownControlStoreWorkerClient();
  for (const db of handles.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function immutableNames(root: string): string[] {
  try {
    return readdirSync(root).sort();
  } catch {
    return [];
  }
}

async function startPausedImmutableCopy() {
  const root = mkdtempSync(join(tmpdir(), 'archiving-pin-'));
  roots.push(root);
  const dataRoot = join(root, 'source');
  const store = await createDemoStore({ dataRoot });
  const coreDb = openCoreDb(dataRoot);
  handles.push(coreDb);
  const ownerId = ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: ownerId });
  await openAdmittedTestNanoHost(coreDb);
  const nativeWorkspaceDb = openWorkspaceDb(dataRoot, workspaceId);
  await openTestNativeWorkspace(nativeWorkspaceDb);
  nativeWorkspaceDb.sqlite.close();
  const immutableRoot = join(dataRoot, 'workspaces', workspaceId, 'evidence', 'backend', 'sha256');
  const before = new Set(immutableNames(immutableRoot));
  const turn = await store.createTurn(workspaceId, DEMO_THREAD_ID, 'Retained', {
    kind: 'user',
    id: ownerId,
  });
  await store.createItem({
    id: allocateEntityId('it'),
    owner: turn.owner,
    threadId: turn.threadId,
    turnId: turn.id,
    type: 'assistant-message',
    status: 'completed',
    text: 'x'.repeat(65_537),
    createdAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
  });
  await store.completeTurn(turn.id, {
    status: 'completed',
    completedAt: new Date().toISOString(),
  });
  expect(await readBlockers({ coreDb, store, workspaceId })).toEqual([]);
  const created = immutableNames(immutableRoot).find((name) => !before.has(name));
  expect(created).toBeDefined();
  const sourcePath = join(immutableRoot, created!);
  expect(readFileSync(sourcePath).length).toBeGreaterThan(0);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const entered = Promise.withResolvers<void>();
  pauseProbe.gate = gate.buffer;
  pauseProbe.sourcePath = sourcePath;
  pauseProbe.entered = () => entered.resolve();
  const stagingParent = join(root, 'staging');
  mkdirSync(stagingParent);
  const backupId = allocateEntityId('wsbak');
  const policy = {
    ...WORKSPACE_BACKUP_POLICY,
    stagingParent,
    admission: new FileStorageAdmission(root, () => 0n),
    expectedRelease: release,
  };
  const input = {
    ...policy,
    source: {
      kind: 'live-workspace' as const,
      dataRoot,
      coreDb,
      store,
      actor: { kind: 'local' as const, userId: ownerId },
    },
    workspaceId,
    expectedSourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    backupId,
    purpose: 'backup' as const,
    bundleRoot: join(dataRoot, 'server', 'backups', 'workspaces', workspaceId, backupId),
  };
  const capturing = createWorkspaceBackup(input);
  await Promise.race([
    entered.promise,
    capturing.then(() => {
      throw new Error('Capture did not reach the protected immutable-byte copy.');
    }),
  ]);
  const db = openWorkspaceDb(dataRoot, workspaceId);
  handles.push(db);
  const invoke = createOperationInvocation({
    coreDb,
    dataRoot,
    store,
    fileAdmission: policy.admission,
    closeWorkspaceMcpSessions: async () => undefined,
    diagnosticsServices: { releaseIdentity: release } as NonNullable<
      OperationInvocationDependencies['diagnosticsServices']
    >,
    inflightCommands: new WeakMap(),
    repositoryWorkspaceDb: (selected) => {
      const opened = openWorkspaceDb(dataRoot, selected);
      handles.push(opened);
      return opened;
    },
  });
  const registry = getWorkspaceRegistryLifecycleFact(coreDb, workspaceId);
  if (!registry) throw new Error('Workspace registry fact is missing.');
  return {
    dataRoot,
    coreDb,
    db,
    backupId,
    capturing,
    releaseCopy: () => {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    },
    archive: () =>
      invoke(
        'workspace.archive',
        { workspaceId },
        { kind: 'public' as const, actor: { kind: 'local' as const, userId: ownerId } }
      ),
  };
}

it('seals the active backup pin when immutable copy resumes before archive', async () => {
  const paused = await startPausedImmutableCopy();
  const client = getControlStoreWorkerClient();
  expect(client.isWorkspaceMutationClosed(paused.dataRoot, workspaceId)).toBe(false);
  expect(inspectCapture(paused.db, workspaceId, paused.backupId)).toMatchObject({
    state: 'active',
  });
  paused.releaseCopy();
  const captured = await paused.capturing;
  expect(captured.disposition).toBe('sealed');
  expect(inspectCapture(paused.db, workspaceId, paused.backupId)).toMatchObject({
    state: 'finished',
  });
}, 120_000);

it('refuses a distinct pin during archive and finishes the existing pin', async () => {
  const paused = await startPausedImmutableCopy();
  const client = getControlStoreWorkerClient();
  expect(inspectCapture(paused.db, workspaceId, paused.backupId)).toMatchObject({
    state: 'active',
  });
  await expect(paused.archive()).resolves.toMatchObject({ state: 'archiving' });
  expect(inspectCapture(paused.db, workspaceId, paused.backupId)).toMatchObject({
    state: 'active',
  });
  const database = `workspace:${workspaceDbPath(paused.dataRoot, workspaceId)}`;
  const freeze = await client.tryFreezeWorkspace(paused.dataRoot, workspaceId, async () => []);
  if (freeze.status !== 'frozen') throw new Error(`Expected a fresh freeze, got ${freeze.status}.`);
  let claim: object | undefined;
  const holding = client.tryPauseForWorkspaceCapture(database, (hold) => {
    claim = hold;
  });
  if (!holding) throw new Error('Expected a native hold on the warm Workspace.');
  const releaseHold = await holding;
  if (!claim) throw new Error('The native hold did not publish its claim.');
  const pinB = allocateEntityId('wsbak');
  const binding = bindWorkspaceCapturePinOwner(paused.coreDb, {
    workspaceId,
    captureId: pinB,
    freeze,
  });
  let pinPosts = 0;
  const detach = observeCoreWriteEntry((event) => {
    if (event.kind === 'post' && event.operation === 'recovery-capture-pin') pinPosts += 1;
  });
  let pinError: unknown;
  try {
    await client.pinWorkspaceCapture(
      binding,
      { workspaceId, captureId: pinB, origin: 'manual' },
      claim
    );
  } catch (error) {
    pinError = error;
  } finally {
    detach();
    releaseHold();
    freeze.release();
  }
  expect(pinPosts).toBe(1);
  expect(pinError).toMatchObject({ code: 'precondition', commit: 'not-committed' });
  expect(inspectCapture(paused.db, workspaceId, pinB)).toBeNull();
  expect(inspectCapture(paused.db, workspaceId, paused.backupId)).toMatchObject({
    state: 'active',
  });
  paused.releaseCopy();
  const captured = await paused.capturing;
  expect(captured.disposition).toBe('sealed');
  expect(inspectCapture(paused.db, workspaceId, paused.backupId)).toMatchObject({
    state: 'finished',
  });
  expect(inspectCapture(paused.db, workspaceId, pinB)).toBeNull();
  paused.db.sqlite.close();
  await expect(paused.archive()).resolves.toMatchObject({ state: 'archived' });
}, 120_000);
