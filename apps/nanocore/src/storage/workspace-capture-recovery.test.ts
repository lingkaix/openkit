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
import { abandonWorkspaceRecoveryAtCore } from './workspace-restore.js';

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

  it('keeps request-thread abandon work flat with 250k closed unrelated Core execution roots', async () => {
    const runSample = async (unrelatedRoots: number) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'capture-abandon-cost-'));
      roots.push(dataRoot);
      const store = await createDemoStore({ dataRoot });
      const core = createTestCoreDb(dataRoot);
      handles.push(core);
      const workspaceId = DEMO_WORKSPACE_ID;
      const ownerId = ensureLocalUser(core);
      recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: ownerId });
      const backupId = allocateEntityId('wsbak');
      const wsDb = openWorkspaceDb(dataRoot, workspaceId);
      handles.push(wsDb);
      protectCapture(wsDb, workspaceId, backupId);
      wsDb.sqlite.close();

      if (unrelatedRoots > 0) {
        core.sqlite.transaction(() => {
          core.sqlite
            .prepare(`
              WITH RECURSIVE seq(n) AS (
                SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?
              )
              INSERT INTO control_executions (
                id, schema_version, owner_json, work_id, definition_version,
                input_fingerprint, phase, revision, terminal_cause,
                exclusion_refs_json, span_json
              )
              SELECT
                'unrelated-closed-' || n,
                1,
                '{"kind":"server"}',
                CASE WHEN n % 2 = 0 THEN ? ELSE 'ws_00000000-0000-7000-8000-000000000099' END,
                'worker-turn/v1',
                'sha256:0000000000000000000000000000000000000000000000000000000000000000',
                'closed',
                1,
                NULL,
                '[]',
                '{"startTimeUnixNano":"1","endTimeUnixNano":"2"}'
              FROM seq
            `)
            .run(unrelatedRoots, workspaceId);
        })();
        expect(
          core.sqlite
            .prepare(
              "SELECT COUNT(*) FROM control_executions WHERE definition_version='worker-turn/v1'"
            )
            .pluck()
            .get()
        ).toBe(unrelatedRoots);

        const scopePlan = core.sqlite
          .prepare(`
            EXPLAIN QUERY PLAN
            SELECT e.phase
            FROM control_executions e
            LEFT JOIN control_execution_steps s ON s.execution_id = e.id
            WHERE e.definition_version = 'core-workspace-recovery/v1' AND e.work_id = ?
          `)
          .all(workspaceId) as Array<{ detail: string }>;
        expect(
          scopePlan.some((row) => row.detail.includes('control_executions_recovery_scope_idx'))
        ).toBe(true);
        expect(scopePlan.some((row) => /\bSCAN\b/.test(row.detail))).toBe(false);

        const stagePlan = core.sqlite
          .prepare(`
            EXPLAIN QUERY PLAN
            SELECT 1 FROM control_execution_steps
            WHERE json_extract(control_json, '$.definitionVersion') = 'core-workspace-recovery/v1'
              AND json_extract(invocation_json, '$.carriage.requestId') = ?
            LIMIT 1
          `)
          .all(backupId) as Array<{ detail: string }>;
        expect(
          stagePlan.some((row) => row.detail.includes('control_execution_steps_recovery_stage_idx'))
        ).toBe(true);
        expect(stagePlan.some((row) => /\bSCAN\b/.test(row.detail))).toBe(false);
      }

      const prototype = Object.getPrototypeOf(core.sqlite.prepare('SELECT 1')) as {
        get: (...args: unknown[]) => unknown;
        all: (...args: unknown[]) => unknown[];
        iterate: (...args: unknown[]) => IterableIterator<unknown>;
      };
      const origGet = prototype.get;
      const origAll = prototype.all;
      const origIterate = prototype.iterate;
      let mainSqlRows = 0;
      let mainExecutionQueries = 0;
      const track = (statement: { source: string }, rows: number) => {
        mainSqlRows += rows;
        if (/\bcontrol_execution(?:s|_steps)\b/i.test(statement.source)) mainExecutionQueries += 1;
      };
      Object.defineProperty(prototype, 'get', {
        value: function (this: { source: string }, ...args: unknown[]) {
          const row = origGet.apply(this, args);
          track(this, row === undefined ? 0 : 1);
          return row;
        },
      });
      Object.defineProperty(prototype, 'all', {
        value: function (this: { source: string }, ...args: unknown[]) {
          const rows = origAll.apply(this, args);
          track(this, rows.length);
          return rows;
        },
      });
      Object.defineProperty(prototype, 'iterate', {
        value: function (this: { source: string }, ...args: unknown[]) {
          const stmt = this;
          const iter = origIterate.apply(this, args);
          return (function* () {
            for (const row of iter) {
              track(stmt, 1);
              yield row;
            }
          })();
        },
      });
      let report: Awaited<ReturnType<typeof abandonWorkspaceRecoveryAtCore>>;
      try {
        report = await abandonWorkspaceRecoveryAtCore(
          { coreDb: core, dataRoot, store, currentAuthority: () => {} },
          { workspaceId, selection: { kind: 'capture', backupId } }
        );
      } finally {
        Object.defineProperty(prototype, 'get', { value: origGet });
        Object.defineProperty(prototype, 'all', { value: origAll });
        Object.defineProperty(prototype, 'iterate', { value: origIterate });
      }
      expect(report).toMatchObject({
        command: 'abandon',
        disposition: 'abandoned',
        workspaceId,
        selection: { kind: 'capture', backupId },
        nextAction: 'none',
      });
      const verifyDb = openWorkspaceDb(dataRoot, workspaceId);
      handles.push(verifyDb);
      expect(inspectCapture(verifyDb, workspaceId, backupId)?.state).toBe('abandoned');
      verifyDb.sqlite.close();
      await shutdownControlStoreWorkerClient();
      core.sqlite.close();
      return { mainSqlRows, mainExecutionQueries };
    };

    const empty = await runSample(0);
    const populated = await runSample(250_000);
    expect(empty.mainExecutionQueries).toBe(0);
    expect(populated.mainExecutionQueries).toBe(0);
    expect(populated.mainSqlRows).toBe(empty.mainSqlRows);
  }, 120_000);
});
