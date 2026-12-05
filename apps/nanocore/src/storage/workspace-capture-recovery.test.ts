// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { restoreWorkspaceRecoveryAdmission } from '../bootstrap/workspace-recovery.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb, openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openWorkspaceDb, openWorkspaceReadDb, type WorkspaceDb } from './db.js';
import { readDataRootLayoutMarker, workspaceDbPath } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import {
  createWorkspaceBackup,
  inspectWorkspaceSnapshot,
  readWorkspaceRecoveryBlockers,
  WORKSPACE_BACKUP_POLICY,
} from './workspace-backup.js';
import { completeCapture, inspectCapture, protectCapture } from './workspace-capture-protection.js';
import * as recovery from './workspace-recovery-journal.js';

const roots: string[] = [];
const handles: (CoreDb | WorkspaceDb)[] = [];

afterEach(async () => {
  await shutdownControlStoreWorkerClient();
  for (const db of handles.splice(0)) if (db.sqlite.open) db.sqlite.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Retains capture authority through its owner, without inventing a Core recovery admission. */
function fixture(competing = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'capture-rejoin-'));
  roots.push(dataRoot);
  const core = createTestCoreDb(dataRoot);
  handles.push(core);
  const userId = ensureLocalUser(core);
  const workspaceId = allocateEntityId('ws');
  const siblingId = allocateEntityId('ws');
  const open = (id: string) => {
    recordWorkspaceOwnerMembership({ coreDb: core, workspaceId: id, ownerUserId: userId });
    const db = openWorkspaceDb(dataRoot, id);
    handles.push(db);
    applyScopedMigrations(db);
    return db;
  };
  const db = open(workspaceId);
  const sibling = open(siblingId);
  const captureId = randomUUID();
  const selected = protectCapture(db, workspaceId, captureId);
  const competitor = competing ? protectCapture(db, workspaceId, randomUUID()) : undefined;
  restoreWorkspaceRecoveryAdmission(core);
  return {
    dataRoot,
    core,
    workspaceId,
    siblingId,
    db,
    sibling,
    captureId,
    selected,
    competitor,
  };
}

/** Local Hot Capture and Source Seal retain exclusion across explicit recovery and native publication. */
describe('retained capture exclusion rejoin', () => {
  it('hands the original live MOVE fence to exact recovery only after capture Worker exit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'live-source-capture-rejoin-'));
    roots.push(root);
    const dataRoot = join(root, 'source');
    const store = await createDemoStore({ dataRoot });
    const coreDb = createTestCoreDb(dataRoot);
    handles.push(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const userId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
    const db = openWorkspaceDb(dataRoot, workspaceId);
    handles.push(db);
    const source = {
      kind: 'live-workspace' as const,
      dataRoot,
      coreDb,
      store,
      actor: { kind: 'local' as const, userId },
    };
    const stagingParent = join(root, 'staging');
    mkdirSync(stagingParent);
    const verification = {
      ...WORKSPACE_BACKUP_POLICY,
      stagingParent,
      admission: new FileStorageAdmission(root, () => 0n),
      expectedRelease: {
        version: '0.1.0-live-source-rejoin',
        buildId: 'live-source-rejoin-oracle',
      },
    };
    const captureId = allocateEntityId('wsbak');
    const bundleRoot = join(dataRoot, 'server/backups/workspaces', workspaceId, captureId);
    const selected = { captureId };
    const census = () =>
      readWorkspaceRecoveryBlockers({ ...source, workspaceId, operation: 'move-out' }, selected);
    const resume = () =>
      recovery.resumeWorkspaceCaptureOwner(coreDb, workspaceId, captureId, census);
    const owned = { ...source, currentAuthority: () => {}, verification };
    const input = { workspaceId, backupId: captureId };
    let worker: Worker | undefined;
    let allowExit!: () => void;
    const exitAllowed = new Promise<void>((resolve) => {
      allowExit = resolve;
    });
    let signalExit!: () => void;
    const exitRequested = new Promise<void>((resolve) => {
      signalExit = resolve;
    });
    const terminate = Worker.prototype.terminate;
    const holdExit = vi.spyOn(Worker.prototype, 'terminate').mockImplementation(async function (
      this: Worker
    ) {
      worker = this;
      signalExit();
      await exitAllowed;
      return terminate.call(this);
    });
    const capturing = createWorkspaceBackup({
      ...verification,
      source,
      workspaceId,
      backupId: captureId,
      purpose: 'move',
      expectedSourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      bundleRoot,
    });
    try {
      await exitRequested;
      expect(worker!.threadId).not.toBe(-1);
      expect(
        getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, workspaceId)
      ).toBeNull();
      let beforeExit: string;
      try {
        beforeExit = resume().status;
      } catch {
        beforeExit = 'refused';
      }
      expect(beforeExit).not.toBe('frozen');
    } finally {
      allowExit();
      holdExit.mockRestore();
      await capturing;
    }
    const captured = await capturing;
    expect(worker!.threadId).toBe(-1);
    expect(captured.disposition).toBe('prepared');
    expect(existsSync(join(bundleRoot, 'seal.json'))).toBe(false);
    expect(getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, workspaceId)).toBeNull();
    expect(
      getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        dataRoot,
        workspaceId,
        'worker-turn-closeout'
      )
    ).toBeNull();
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
    expect(
      readWorkspaceRecoveryBlockers({ ...source, workspaceId }, { captureId: randomUUID() })
    ).toEqual([{ kind: 'unavailable', reason: 'unavailable', actions: [] }]);
    expect(census()).toEqual([]);
    const freeze = resume();
    expect(freeze.status).toBe('frozen');
    if (freeze.status !== 'frozen')
      throw new Error('Expected the original live capture exclusion.');
    const foreign = getControlStoreWorkerClient().tryFreezeWorkspace(
      join(dataRoot, 'foreign-native-scope'),
      workspaceId,
      () => []
    );
    if (foreign.status !== 'frozen') throw new Error('Expected an unrelated freeze.');
    try {
      await expect(inspectWorkspaceSnapshot(input, owned)).rejects.toThrow();
      await expect(inspectWorkspaceSnapshot(input, owned, foreign)).rejects.toThrow();
      await expect(
        inspectWorkspaceSnapshot({ ...input, backupId: allocateEntityId('wsbak') }, owned, freeze)
      ).rejects.toThrow();
      const inspected = await inspectWorkspaceSnapshot(input, owned, freeze);
      expect(inspected.disposition).toBe('staged');
      expect(inspected.manifest.purpose).toBe('move');
      expect(inspected.report.manifestDigest).toBe(captured.report.manifestDigest);
      // Local Hot Capture step 4 requires exact pooled bytes, not a manifest-only inspection.
      const entry = captured.manifest.inventory[0]!;
      const object = join(
        dataRoot,
        'server/backups/workspaces',
        workspaceId,
        'objects',
        entry.sha256.slice(7)
      );
      const original = readFileSync(object);
      const originalMode = lstatSync(object).mode & 0o777;
      chmodSync(object, originalMode | 0o200);
      try {
        writeFileSync(object, Buffer.from('damaged retained object'));
        await expect(inspectWorkspaceSnapshot(input, owned, freeze)).rejects.toThrow();
      } finally {
        try {
          writeFileSync(object, original);
        } finally {
          chmodSync(object, originalMode);
        }
      }
    } finally {
      foreign.release();
      freeze.release();
    }
    await expect(inspectWorkspaceSnapshot(input, owned, freeze)).rejects.toThrow();
    const retry = resume();
    if (retry.status !== 'frozen') throw new Error('Expected an explicit selected-capture retry.');
    freeze.release();
    expect(getControlStoreWorkerClient().ownsWorkspaceFreeze(dataRoot, workspaceId, retry)).toBe(
      true
    );
    retry.release();
    // An unrelated retained publication is still a blocker for the selected capture.
    protectCapture(db, workspaceId, randomUUID());
    expect(census()).not.toEqual([]);
    let competing: string;
    try {
      competing = resume().status;
    } catch {
      competing = 'refused';
    }
    expect(competing).not.toBe('frozen');
    expect(getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, workspaceId)).toBeNull();
    expect(
      getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        dataRoot,
        workspaceId,
        'worker-turn-closeout'
      )
    ).toBeNull();
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
  }, 30_000);

  it('rejoins a SQL-only boot capture for exact native recovery while publishers remain fenced', async () => {
    const f = fixture();
    const client = getControlStoreWorkerClient();
    expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(false);
    expect(
      getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, f.workspaceId)
    ).toBeNull();
    expect(
      getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        f.dataRoot,
        f.workspaceId,
        'worker-turn-closeout'
      )
    ).toBeNull();
    await openTestNativeWorkspace(f.sibling);
    expect(isScopeAdmitted(f.dataRoot, 'workspace', f.siblingId)).toBe(true);
    const releaseSibling = getControlStoreWorkerClient().enterWorkspaceMutation(
      f.dataRoot,
      f.siblingId
    );
    expect(releaseSibling).toBeTypeOf('function');
    releaseSibling!();
    expect(() =>
      recovery.resumeWorkspaceCaptureOwner(f.core, f.workspaceId, randomUUID(), () => [])
    ).toThrow();
    const resume = () =>
      recovery.resumeWorkspaceCaptureOwner(f.core, f.workspaceId, f.captureId, () => []);
    const first = resume();
    if (first.status !== 'frozen') throw new Error('Expected the retained capture owner.');
    const stale = recovery.bindWorkspaceCaptureNativeOwner(
      f.core,
      f.workspaceId,
      f.captureId,
      first
    );
    first.release();
    await expect(client.open(stale.binding.command, stale)).rejects.toThrow();
    restoreWorkspaceRecoveryAdmission(f.core);
    const freeze = resume();
    if (freeze.status !== 'frozen') throw new Error('Expected an explicit selected-capture retry.');
    const call = recovery.bindWorkspaceCaptureNativeOwner(
      f.core,
      f.workspaceId,
      f.captureId,
      freeze
    );
    // The physical file is replaced after valid owner selection: pathname equality grants nothing.
    const path = workspaceDbPath(f.dataRoot, f.workspaceId);
    const original = `${path}.original`;
    renameSync(path, original);
    copyFileSync(original, path);
    try {
      await expect(client.open(call.binding.command, call)).rejects.toThrow();
      expect(inspectCapture(f.db, f.workspaceId, f.captureId)).toEqual(f.selected);
    } finally {
      rmSync(path);
      renameSync(original, path);
    }
    await client.open(call.binding.command, call);
    const terminal = {
      workspaceId: f.workspaceId,
      captureId: f.captureId,
      state: 'abandoned' as const,
    };
    await expect(client.recoveryCapture(call.binding.command.database, terminal)).rejects.toThrow();
    expect(inspectCapture(f.db, f.workspaceId, f.captureId)).toEqual(f.selected);
    await client.recoveryCapture(call.binding.command.database, terminal, call);
    expect(inspectCapture(f.db, f.workspaceId, f.captureId)?.state).toBe('abandoned');
    expect(
      getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, f.workspaceId)
    ).toBeNull();
    expect(
      getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        f.dataRoot,
        f.workspaceId,
        'worker-turn-closeout'
      )
    ).toBeNull();
    freeze.release();
    expect(
      getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, f.workspaceId)
    ).toBeNull();
    expect(isScopeAdmitted(f.dataRoot, 'workspace', f.workspaceId)).toBe(false);
    // A retained first-terminal result can outlive its ACK; explicit retry keeps the same quarantine.
    const terminalRetry = resume();
    expect(terminalRetry.status).toBe('frozen');
    if (terminalRetry.status !== 'frozen') throw new Error('Expected an exact terminal retry.');
    terminalRetry.release();
    expect(
      getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, f.workspaceId)
    ).toBeNull();
  }, 30_000);

  it('preserves a real source capture exclusion across its Core terminal revision', async () => {
    const root = mkdtempSync(join(tmpdir(), 'source-core-capture-rejoin-'));
    roots.push(root);
    const dataRoot = join(root, 'source');
    await createDemoStore({ dataRoot });
    const core = createTestCoreDb(dataRoot);
    handles.push(core);
    await openAdmittedTestNanoHost(core);
    const workspaceId = DEMO_WORKSPACE_ID;
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId,
      ownerUserId: ensureLocalUser(core),
    });
    await shutdownControlStoreWorkerClient();
    const stagingParent = join(root, 'staging');
    mkdirSync(stagingParent);
    const captureId = allocateEntityId('wsbak');
    const captured = await createWorkspaceBackup({
      ...WORKSPACE_BACKUP_POLICY,
      source: { kind: 'stopped-data-root', dataRoot },
      workspaceId,
      backupId: captureId,
      purpose: 'move',
      expectedSourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      expectedRelease: { version: '0.1.0-source-rejoin', buildId: 'source-rejoin-oracle' },
      bundleRoot: join(root, 'move-bundle'),
      stagingParent,
      admission: new FileStorageAdmission(root, () => 0n),
    });
    expect(captured.disposition).toBe('prepared');
    const prepared = recovery.readRecoveryExecution(core, captureId);
    expect(prepared?.state).toBe('prepared');
    const db = openWorkspaceDb(dataRoot, workspaceId);
    handles.push(db);
    restoreWorkspaceRecoveryAdmission(core);
    const resume = () =>
      recovery.resumeWorkspaceCaptureOwner(core, workspaceId, captureId, () => []);
    const first = resume();
    if (first.status !== 'frozen') throw new Error('Expected the prepared source capture owner.');
    completeCapture(db, workspaceId, captureId);
    recovery.finishRecoveryExecution(core, captureId, 'finished');
    expect(recovery.readRecoveryExecution(core, captureId)?.revision).toBe(prepared!.revision + 1);
    expect(() =>
      recovery.bindWorkspaceCaptureNativeOwner(core, workspaceId, captureId, first)
    ).not.toThrow();
    first.release();
    const terminal = resume();
    expect(terminal.status).toBe('frozen');
    if (terminal.status !== 'frozen')
      throw new Error('Expected the same source capture exclusion.');
    expect(getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, workspaceId)).toBeNull();
    expect(
      getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        dataRoot,
        workspaceId,
        'worker-turn-closeout'
      )
    ).toBeNull();
    terminal.release();
    expect(getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, workspaceId)).toBeNull();
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
  }, 30_000);

  it('refuses ambiguous active captures without inspecting blockers or weakening protection', () => {
    const f = fixture(true);
    const inspect = vi.fn(() => []);
    for (const captureId of [f.captureId, f.competitor!.captureId]) {
      expect(() =>
        recovery.resumeWorkspaceCaptureOwner(f.core, f.workspaceId, captureId, inspect)
      ).toThrow();
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(inspectCapture(f.db, f.workspaceId, f.captureId)).toEqual(f.selected);
    expect(inspectCapture(f.db, f.workspaceId, f.competitor!.captureId)).toEqual(f.competitor);
    expect(
      getControlStoreWorkerClient().enterWorkspaceMutation(f.dataRoot, f.workspaceId)
    ).toBeNull();
    expect(
      getControlStoreWorkerClient().enterWorkspaceLatePublisher(
        f.dataRoot,
        f.workspaceId,
        'worker-turn-closeout'
      )
    ).toBeNull();
  });
});

it.each(['finished', 'abandoned'] as const)(
  'S4P FIX-2 cold capture %s opens only for the original retained freeze',
  async (state) => {
    const f = fixture();
    f.db.sqlite.close();
    const client = getControlStoreWorkerClient();
    const freeze = recovery.resumeWorkspaceCaptureOwner(
      f.core,
      f.workspaceId,
      f.captureId,
      () => []
    );
    const foreign = client.tryFreezeWorkspace(join(f.dataRoot, 'foreign'), f.workspaceId, () => []);
    if (freeze.status !== 'frozen' || foreign.status !== 'frozen')
      throw new Error('Expected distinct frozen owners.');
    const posts = vi.spyOn(Worker.prototype, 'postMessage');
    try {
      const call = recovery.bindWorkspaceCaptureNativeOwner(
        f.core,
        f.workspaceId,
        f.captureId,
        freeze
      );
      const opens = () =>
        posts.mock.calls.filter(
          ([message]) => message?.operation === 'open' && message.path === call.binding.path
        );
      await expect(
        client.open(call.binding.command, { ...call, freeze: foreign })
      ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
      expect(opens()).toHaveLength(0);
      expect(client.enterWorkspaceMutation(f.dataRoot, f.workspaceId)).toBeNull();
      await client.open(call.binding.command, call);
      expect(opens()).toHaveLength(1);
      await client.recoveryCapture(
        call.binding.command.database,
        {
          workspaceId: f.workspaceId,
          captureId: f.captureId,
          state,
        },
        call
      );
      const reader = openWorkspaceReadDb(f.dataRoot, f.workspaceId);
      try {
        expect(inspectCapture(reader, f.workspaceId, f.captureId)).toMatchObject({ state });
      } finally {
        reader.sqlite.close();
      }
    } finally {
      posts.mockRestore();
      foreign.release();
      freeze.release();
    }
  }
);
