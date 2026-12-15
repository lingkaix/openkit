// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted } from '../bootstrap/readiness.js';
import { restoreWorkspaceRecoveryAdmission } from '../bootstrap/workspace-recovery.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { archiveTestWorkspaceForOfflineMove } from '../test-support/archived-workspace.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import { type CoreDb, openWorkspaceDb, type WorkspaceDb, workspaceDbPath } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyScopedMigrations } from './migrate.js';
import { createWorkspaceBackup, WORKSPACE_BACKUP_POLICY } from './workspace-backup.js';
import { inspectCapture, protectCapture } from './workspace-capture-protection.js';
import { inspectWorkspaceRecoveryAtCore } from './workspace-move.js';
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
  it('W4–W5: hands stopped-root MOVE preparation to exact recovery only after the Root lock is released', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stopped-source-capture-rejoin-'));
    roots.push(root);
    const dataRoot = join(root, 'source');
    const store = await createDemoStore({ dataRoot });
    const coreDb = createTestCoreDb(dataRoot);
    handles.push(coreDb);
    await openAdmittedTestNanoHost(coreDb);
    const workspaceId = DEMO_WORKSPACE_ID;
    const ownerId = ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: ownerId });
    await archiveTestWorkspaceForOfflineMove({ coreDb, store, workspaceId, ownerId });
    const stagingParent = join(root, 'staging');
    mkdirSync(stagingParent);
    const backupId = allocateEntityId('wsbak');
    const bundleRoot = join(root, 'move');
    const selection = { kind: 'capture' as const, backupId };
    const inspect = (selected = selection) =>
      recovery.withRecoveryRoot(dataRoot, async (core) =>
        inspectWorkspaceRecoveryAtCore(core, { dataRoot, workspaceId, selection: selected })
      );
    const sourceDb = workspaceDbPath(dataRoot, workspaceId);
    const bytes = readFileSync(sourceDb);

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal!: () => void;
    const entered = new Promise<void>((resolve) => {
      signal = resolve;
    });
    const admission = new FileStorageAdmission(root, () => 0n);
    // Pause an actual source copy while preparation owns the Root lock, before W5.
    const backup = Database.prototype.backup;
    const copy = vi.spyOn(Database.prototype, 'backup').mockImplementation(async function (
      this: Database.Database,
      ...args: Parameters<typeof backup>
    ) {
      if (this.name === coreDb.sqlite.name) {
        signal();
        await held;
      }
      return backup.apply(this, args);
    });
    const pending = createWorkspaceBackup({
      ...WORKSPACE_BACKUP_POLICY,
      stagingParent,
      admission,
      source: { kind: 'stopped-data-root', dataRoot },
      workspaceId,
      backupId,
      purpose: 'move',
      expectedSourceDeploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
      expectedRelease: { version: '0.1.0-stopped-source-rejoin', buildId: 'stopped-source-rejoin' },
      bundleRoot,
    });
    // Observe an early rejection instead of waiting forever for a cut it cannot reach.
    try {
      await Promise.race([
        entered,
        pending.then(() => {
          throw new Error('MOVE completed before the held copy.');
        }),
      ]);
      await expect(inspect()).rejects.toMatchObject({ code: 'root-locked' });
      expect(recovery.readRecoveryExecution(coreDb, backupId)).toBeUndefined();
      expect(existsSync(join(bundleRoot, 'seal.json'))).toBe(false);
    } finally {
      release();
      copy.mockRestore();
      await pending;
    }
    const captured = await pending;
    expect(captured.disposition).toBe('prepared');
    const retained = recovery.readRecoveryExecution(coreDb, backupId);
    expect(retained?.proof.manifest).toEqual(captured.manifest);
    await expect(
      inspect({ kind: 'capture', backupId: allocateEntityId('wsbak') })
    ).rejects.toThrow();
    const first = await inspect();
    expect(first).toMatchObject({
      disposition: 'prepared',
      workspaceId,
      selection,
      capture: { manifestDigest: captured.report.manifestDigest },
    });
    expect(await inspect()).toEqual(first);
    expect(recovery.readRecoveryExecution(coreDb, backupId)).toEqual(retained);
    expect(readFileSync(sourceDb)).toEqual(bytes);
    expect(existsSync(join(bundleRoot, 'seal.json'))).toBe(false);
    restoreWorkspaceRecoveryAdmission(coreDb);
    expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
    expect(getControlStoreWorkerClient().enterWorkspaceMutation(dataRoot, workspaceId)).toBeNull();
  }, 120_000);

  it('refuses ambiguous active captures without inspecting blockers or weakening protection', async () => {
    const f = fixture(true);
    const inspect = vi.fn(() => []);
    for (const captureId of [f.captureId, f.competitor!.captureId]) {
      await expect(
        recovery.resumeWorkspaceCaptureOwner(f.core, f.workspaceId, captureId, inspect)
      ).rejects.toThrow();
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
