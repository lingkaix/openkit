// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import { restoreWorkspaceRecoveryAdmission } from '../bootstrap/workspace-recovery.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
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

  it('keeps public-route capture abandon flat on Main across Workspace history and 250k unrelated Core roots, and refuses unsupported recovery versions', async () => {
    const postOperation = async (
      app: ReturnType<typeof createAppWithLocalIdentity>,
      operation: string,
      body: Record<string, unknown>,
      requestId?: string
    ) =>
      app.request(`/api/app/operations/${operation}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(requestId ? { 'x-openkit-request-id': requestId } : {}),
        },
        body: JSON.stringify(body),
      });

    const measureAbandon = async (
      app: ReturnType<typeof createAppWithLocalIdentity>,
      core: CoreDb,
      store: Awaited<ReturnType<typeof createDemoStore>>,
      workspaceId: string,
      backupId: string
    ) => {
      const reloadSpy = vi.spyOn(store, 'reloadRecoveredWorkspace');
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
      let response: Response;
      try {
        response = await postOperation(app, 'workspace.recovery-abandon', {
          workspaceId,
          selection: { kind: 'capture', backupId },
        });
      } finally {
        Object.defineProperty(prototype, 'get', { value: origGet });
        Object.defineProperty(prototype, 'all', { value: origAll });
        Object.defineProperty(prototype, 'iterate', { value: origIterate });
      }
      const reloadCalls = reloadSpy.mock.calls.length;
      reloadSpy.mockRestore();
      return { response, reloadCalls, mainSqlRows, mainExecutionQueries };
    };

    const runSample = async (extraThreads: number, unrelatedRoots: number) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'capture-abandon-cost-'));
      roots.push(dataRoot);
      const store = await createDemoStore({ dataRoot });
      const core = createTestCoreDb(dataRoot);
      handles.push(core);
      const workspaceId = DEMO_WORKSPACE_ID;
      const nanoHostStorage = await openAdmittedTestNanoHost(core);
      const ownerId = ensureLocalUser(core);
      recordWorkspaceOwnerMembership({ coreDb: core, workspaceId, ownerUserId: ownerId });
      const app = createAppWithLocalIdentity({
        mode: 'local',
        dataRoot,
        store,
        coreDb: core,
        turnExecutor: new SimulatedTurnExecutor({ coreDb: core }),
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        nanoHostStorage,
        releaseIdentity: { releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) },
      });

      for (let i = 0; i < extraThreads; i += 1) {
        const created = await postOperation(
          app,
          'thread.create',
          {
            workspaceId,
            name: `History thread ${i}`,
            visibility: 'workspace',
          },
          randomUUID()
        );
        expect(created.status, await created.clone().text()).toBe(200);
      }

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
      }

      const plantActiveCapture = () => {
        const backupId = allocateEntityId('wsbak');
        const wsDb = openWorkspaceDb(dataRoot, workspaceId);
        handles.push(wsDb);
        protectCapture(wsDb, workspaceId, backupId);
        wsDb.sqlite.close();
        return backupId;
      };

      // 1. Open admission path.
      const openBackupId = plantActiveCapture();
      const open = await measureAbandon(app, core, store, workspaceId, openBackupId);
      expect(open.response.status, await open.response.clone().text()).toBe(200);
      expect(open.reloadCalls).toBe(0);
      expect(open.mainExecutionQueries).toBe(0);

      // 2. Closed recovery admission path.
      const closedBackupId = plantActiveCapture();
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
      getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(dataRoot, workspaceId, {
        captureId: closedBackupId,
      });
      const closed = await measureAbandon(app, core, store, workspaceId, closedBackupId);
      expect(closed.response.status, await closed.response.clone().text()).toBe(200);
      expect(closed.reloadCalls).toBe(0);
      expect(closed.mainExecutionQueries).toBe(0);
      expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);

      // 3. Resumed recovery admission path after invalid config 409.
      const resumedBackupId = plantActiveCapture();
      const configPath = join(dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
      const configBefore = readFileSync(configPath);
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
      getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(dataRoot, workspaceId, {
        captureId: resumedBackupId,
      });
      writeFileSync(configPath, '{');
      const invalid = await postOperation(app, 'workspace.recovery-abandon', {
        workspaceId,
        selection: { kind: 'capture', backupId: resumedBackupId },
      });
      expect(invalid.status).toBe(409);
      writeFileSync(configPath, configBefore);
      const resumed = await measureAbandon(app, core, store, workspaceId, resumedBackupId);
      expect(resumed.response.status, await resumed.response.clone().text()).toBe(200);
      expect(resumed.reloadCalls).toBe(0);
      expect(resumed.mainExecutionQueries).toBe(0);
      expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);

      // 4. Single recovery census decider refuses unsupported core-workspace-recovery/v2 records.
      if (extraThreads === 1) {
        const v2BackupId = plantActiveCapture();
        core.sqlite
          .prepare(`
            INSERT INTO control_executions (
              id, schema_version, owner_json, work_id, definition_version,
              input_fingerprint, phase, revision, terminal_cause,
              exclusion_refs_json, span_json
            ) VALUES (
              'recovery-v2-root', 1, '{"kind":"server"}', ?, 'core-workspace-recovery/v2',
              'sha256:0000000000000000000000000000000000000000000000000000000000000000',
              'closed', 1, NULL, '[]', '{"startTimeUnixNano":"1","endTimeUnixNano":"2"}'
            )
          `)
          .run(workspaceId);
        core.sqlite
          .prepare(`
            INSERT INTO control_execution_steps (
              execution_id, step_id, schema_version, ordinal, parent_step_id, state,
              invocation_id, control_json, invocation_json, span_json
            ) VALUES (
              'recovery-v2-root', 'step-1', 1, 1, NULL, 'completed',
              'inv-v2-1',
              ?,
              ?,
              '{"startTimeUnixNano":"1","endTimeUnixNano":"2"}'
            )
          `)
          .run(
            JSON.stringify({
              workId: workspaceId,
              definitionVersion: 'core-workspace-recovery/v2',
              kind: 'admit',
              invocationId: 'inv-v2-1',
              actor: { kind: 'system', id: 'recovery-v2' },
              inputRefs: [],
              authorityRefs: [],
              outputRefs: [],
              physicalFenceRefs: [],
              retryPermitted: false,
              deadlineUnixNano: null,
              target: null,
              fingerprint: 'f',
            }),
            JSON.stringify({
              parent: null,
              carriage: { operation: 'workspace.recovery', requestId: 'req-v2', sequence: 1 },
              clock: {
                admittedUnixNano: '1',
                admittedMonotonicNano: '1',
                processWitness: 'w',
              },
            })
          );
        const refusedV2 = await postOperation(app, 'workspace.recovery-abandon', {
          workspaceId,
          selection: { kind: 'capture', backupId: v2BackupId },
        });
        expect(refusedV2.status).toBe(409);
      }

      await shutdownControlStoreWorkerClient();
      core.sqlite.close();
      return {
        openRows: open.mainSqlRows,
        closedRows: closed.mainSqlRows,
        resumedRows: resumed.mainSqlRows,
      };
    };

    const small = await runSample(1, 0);
    const large = await runSample(13, 250_000);
    expect(large.openRows).toBe(small.openRows);
    expect(large.closedRows).toBe(small.closedRows);
    expect(large.resumedRows).toBe(small.resumedRows);
  }, 120_000);
});
