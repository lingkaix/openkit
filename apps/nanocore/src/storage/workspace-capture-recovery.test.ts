// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { isMainThread, Worker } from 'node:worker_threads';
import { allocateEntityId } from '@openkit/protocol';
import { WorkspaceSnapshotReportSchema } from '@openkit/protocol/retained';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isScopeAdmitted, refuseScope } from '../bootstrap/readiness.js';
import { restoreWorkspaceRecoveryAdmission } from '../bootstrap/workspace-recovery.js';
import { SimulatedTurnExecutor } from '../lib/simulator.js';
import { FsStore } from '../lib/store.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createAppWithLocalIdentity } from '../test-support/app.js';
import { archiveTestWorkspaceForOfflineMove } from '../test-support/archived-workspace.js';
import {
  createDemoStore,
  DEMO_WORKSPACE_ID,
  retainSharedAssistantTurn,
} from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { createTestCoreDb } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import {
  createWorkspaceDeletionRequest,
  listWorkspaceDeletionRequests,
  WorkspaceDeletionRequestRecordSchema,
  writeWorkspaceDeletionRequest,
} from '../workspace-deletion-request.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  type CoreDb,
  openWorkspaceDb,
  openWorkspaceReadDb,
  type WorkspaceDb,
  workspaceDbPath,
} from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import * as immutable from './immutable-content-read.js';
import { applyScopedMigrations } from './migrate.js';
import {
  createWorkspaceBackup,
  readWorkspaceBackupManifest,
  WORKSPACE_BACKUP_POLICY,
} from './workspace-backup.js';
import { abandonCapture, inspectCapture, protectCapture } from './workspace-capture-protection.js';
import * as records from './workspace-file-records.js';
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

  describe('public-route capture abandon', () => {
    const workspaceId = DEMO_WORKSPACE_ID;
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

    async function setup() {
      const dataRoot = mkdtempSync(join(tmpdir(), 'capture-abandon-cost-'));
      roots.push(dataRoot);
      const store = await createDemoStore({ dataRoot });
      const core = createTestCoreDb(dataRoot);
      handles.push(core);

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

      const plantActiveCapture = () => {
        const backupId = allocateEntityId('wsbak');
        const db = openWorkspaceDb(dataRoot, workspaceId);
        try {
          protectCapture(db, workspaceId, backupId);
        } finally {
          db.sqlite.close();
        }
        return backupId;
      };
      const abandon = (backupId: string) =>
        postOperation(app, 'workspace.recovery-abandon', {
          workspaceId,
          selection: { kind: 'capture', backupId },
        });
      const state = (id: string) => {
        const db = openWorkspaceReadDb(dataRoot, workspaceId);
        try {
          return inspectCapture(db, workspaceId, id)?.state;
        } finally {
          db.sqlite.close();
        }
      };
      return { app, core, ownerId, dataRoot, store, plantActiveCapture, abandon, state };
    }

    type Fixture = Awaited<ReturnType<typeof setup>>;

    // Produce real, independently addressed immutable proofs from a sealed backup.
    async function seedRecovery(f: Fixture, count: number, pending = false) {
      const { app, core, dataRoot } = f;
      const backupId = allocateEntityId('wsbak');
      const response = await postOperation(app, 'workspace.backup-capture', {
        workspaceId,
        backupId,
        purpose: 'backup',
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const capture = WorkspaceSnapshotReportSchema.parse(await response.json()).capture!;
      const bundleRoot = join(dataRoot, 'server/backups/workspaces', workspaceId, backupId);
      const manifest = readWorkspaceBackupManifest(bundleRoot);
      for (let i = 0; i < count; i++) {
        const requestId = randomUUID();
        const candidate = join(
          `${dataRoot}.workspace-recovery-${requestId}`,
          'workspaces',
          workspaceId
        );
        recovery.prepareRecoveryExecution(core, requestId, candidate, {
          input: {
            command: 'restore',
            dataRoot,
            bundleRoot,
            workspaceId,
            requestId,
            acknowledgeLostSafety: false,
          },
          manifest,
          capture,
          result: recovery.recoveryReport('restore', 'prepared', capture),
        });
        if (!pending)
          recovery.finishRecoveryExecution(
            core,
            requestId,
            'abandoned',
            recovery.recoveryReport('abandon', 'abandoned', capture)
          );
      }
      expect(recovery.listRecoveryExecutions(core, workspaceId)).toHaveLength(count);
      expect(recovery.unresolvedRecoveryExecutions(core, workspaceId)).toHaveLength(
        pending ? count : 0
      );
    }

    function seedRetired(f: Fixture, count: number) {
      const { ownerId, dataRoot } = f;
      const db = openWorkspaceDb(dataRoot, workspaceId);
      const ids: string[] = [];
      try {
        for (let i = 0; i < count; i++) {
          const id = allocateEntityId('wsbak');
          protectCapture(db, workspaceId, id);
          abandonCapture(db, workspaceId, id);
          expect(inspectCapture(db, workspaceId, id)?.state).toBe('abandoned');
          ids.push(id);
          const request = createWorkspaceDeletionRequest(dataRoot, {
            workspaceId,
            requestId: randomUUID(),
            originalOwnerUserId: ownerId,
            initiatingUserId: ownerId,
            expectedRegistryRevision: 1,
            confirmation: `permanently-delete-workspace:${workspaceId}:1`,
            createdAt: new Date().toISOString(),
          });
          writeWorkspaceDeletionRequest(dataRoot, { ...request, phase: 'blocked' });
        }
      } finally {
        db.sqlite.close();
      }
      expect(listWorkspaceDeletionRequests(dataRoot, workspaceId).map((row) => row.phase)).toEqual(
        Array(count).fill('blocked')
      );
      return ids;
    }

    // Observe execution, including SELECTs that scan and return no rows. Worker isolates
    // do not inherit these spies. Forward every call and restore built-in ESM bindings.
    async function observeMain(f: Fixture, backupId: string, run: () => Promise<void>) {
      const { core, store, dataRoot } = f;
      expect(isMainThread).toBe(true);
      const statement = Object.getPrototypeOf(core.sqlite.prepare('SELECT 1'));
      const sql = { execution: 0, history: 0, captures: 0, rows: 0 };
      const statements = (['get', 'all', 'iterate'] as const).map((method) => {
        const original = statement[method];
        return vi.spyOn(statement, method).mockImplementation(function (
          this: { source: string },
          ...args: unknown[]
        ) {
          if (/\bcontrol_execution(?:s|_steps)\b/i.test(this.source)) sql.execution++;
          if (/\bcontrol_(?:threads|turns|product_entries)\b/i.test(this.source)) sql.history++;
          if (/\bworkspace_capture_records\b/i.test(this.source)) sql.captures++;
          const result = Reflect.apply(original, this, args);
          if (method === 'iterate') {
            return (function* () {
              for (const row of result as Iterable<unknown>) {
                sql.rows++;
                yield row;
              }
            })();
          }
          sql.rows +=
            method === 'all' ? (result as unknown[]).length : Number(result !== undefined);
          return result;
        });
      });
      const reload = vi.spyOn(store, 'reloadRecoveredWorkspace');
      const load = vi.spyOn(records, 'loadWorkspace');
      const history = vi.spyOn(
        FsStore as unknown as { readWorkspaceHistory: () => unknown },
        'readWorkspaceHistory'
      );
      const opens = vi.spyOn(fs, 'openSync');
      const reads = vi.spyOn(immutable, 'readImmutableContentBytes');
      const dirs = vi.spyOn(fs, 'readdirSync');
      const asyncDirs = vi.spyOn(fsp, 'readdir');
      const parse = vi.spyOn(WorkspaceDeletionRequestRecordSchema, 'parse');
      const stats = vi.spyOn(fs, 'lstatSync');
      const asyncStats = vi.spyOn(fsp, 'lstat');
      syncBuiltinESMExports();

      // Identify the actual worker reply before any consumer can discard a collection.
      const requests = new WeakMap<Worker, Set<number>>();
      const sizes: number[] = [];
      const post = Worker.prototype.postMessage;
      const send = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
        this: Worker,
        message,
        ...rest
      ) {
        if (
          message?.kind === 'read-snapshot' &&
          message.request.queryName === 'core.workspace-capture-abandon-state'
        ) {
          const ids = requests.get(this) ?? new Set<number>();
          ids.add(message.id);
          requests.set(this, ids);
        }
        return Reflect.apply(post, this, [message, ...rest]);
      });
      const emit = Worker.prototype.emit;
      const receive = vi.spyOn(Worker.prototype, 'emit').mockImplementation(function (
        this: Worker,
        event,
        ...args
      ) {
        const frame = args[0] as { kind: string; id: number; result: { value: unknown } };
        if (
          event === 'message' &&
          frame?.kind === 'read-snapshot-reply' &&
          requests.get(this)?.delete(frame.id)
        ) {
          sizes.push(serialize(frame.result.value).byteLength);
        }
        return Reflect.apply(emit, this, [event, ...args]);
      });
      try {
        await run();
        const proofRoot = `${join(dataRoot, 'server/evidence/backend/sha256')}/`;
        const proofPaths = opens.mock.calls
          .map(([path]) => String(path))
          .filter((path) => path.startsWith(proofRoot));
        let proofBytes = 0;
        for (const [i, call] of reads.mock.calls.entries()) {
          const result = reads.mock.results[i]!;
          if (call[1].kind === 'server' && result.type === 'return')
            proofBytes += result.value.byteLength;
        }
        const deletionRoot = join(dataRoot, 'server/exports/workspace-deletions', workspaceId);
        const backupRoot = `${join(dataRoot, 'server/backups/workspaces', workspaceId)}/`;
        return {
          sql: { ...sql },
          sizes,
          proofPaths,
          proofBytes,
          reloads: reload.mock.calls.length,
          loads: load.mock.calls.length,
          histories: history.mock.calls.length,
          directories: [...dirs.mock.calls, ...asyncDirs.mock.calls].filter(
            ([path]) => path === deletionRoot
          ).length,
          parses: parse.mock.calls.length,
          otherSeals: [...stats.mock.calls, ...asyncStats.mock.calls].filter(
            ([path]) =>
              String(path).startsWith(backupRoot) &&
              String(path).slice(backupRoot.length).split('/')[0] !== backupId
          ).length,
        };
      } finally {
        for (const spy of [
          ...statements,
          reload,
          load,
          history,
          opens,
          reads,
          dirs,
          asyncDirs,
          parse,
          stats,
          asyncStats,
          send,
          receive,
        ])
          spy.mockRestore();
        syncBuiltinESMExports();
      }
    }

    it('detects Main history work and a real worker reply in the positive control', async () => {
      const f = await setup();
      await seedRecovery(f, 1);
      const [other] = seedRetired(f, 1);
      const id = f.plantActiveCapture();
      const client = getControlStoreWorkerClient();
      const freeze = await client.tryFreezeWorkspaceAfterDrain(
        f.dataRoot,
        workspaceId,
        async () => [],
        async () => []
      );
      if (freeze.status !== 'frozen') throw new Error('Expected test freeze');
      try {
        const sample = await observeMain(f, id, async () => {
          await f.store.reloadRecoveredWorkspace(workspaceId, freeze);
          recovery.listRecoveryExecutions(f.core, workspaceId);
          listWorkspaceDeletionRequests(f.dataRoot, workspaceId);
          await fsp.readdir(join(f.dataRoot, 'server/exports/workspace-deletions', workspaceId));
          await fsp
            .lstat(join(f.dataRoot, 'server/backups/workspaces', workspaceId, other!, 'seal.json'))
            .catch((error) => expect(error.code).toBe('ENOENT'));
          expect(f.state(id)).toBe('active');
          await client.readCoreSnapshotAtRoot(f.dataRoot, 'core.workspace-capture-abandon-state', {
            workspaceId,
            captureId: id,
          });
        });
        expect(sample.proofPaths.length).toBeGreaterThan(0);
        expect(sample.proofBytes).toBeGreaterThan(0);
        expect(sample).toMatchObject({
          loads: 1,
          histories: 1,
          reloads: 1,
          directories: 2,
          parses: 1,
          otherSeals: 1,
        });
        for (const count of Object.values(sample.sql)) expect(count).toBeGreaterThan(0);
        expect(sample.sizes).toHaveLength(1);
        expect(sample.sizes[0]).toBeGreaterThan(0);
        const empty = await observeMain(f, id, async () => {
          expect([
            ...f.core.sqlite.prepare('SELECT id FROM control_executions WHERE 0').iterate(),
          ]).toEqual([]);
        });
        expect(empty.sql).toMatchObject({ execution: 1, rows: 0 });
      } finally {
        freeze.release();
      }
    }, 120_000);

    it.each(['corrupt proof', 'unresolved request', 'Restoring'])(
      'refuses %s before changing the pin',
      async (fault) => {
        const f = await setup();
        if (fault !== 'Restoring') await seedRecovery(f, 1, fault === 'unresolved request');
        const id = f.plantActiveCapture();
        if (fault === 'corrupt proof') {
          const sample = await observeMain(f, id, async () => {
            recovery.listRecoveryExecutions(f.core, workspaceId);
          });
          expect(sample.proofPaths).toHaveLength(1);
          const path = sample.proofPaths[0]!;
          const bytes = readFileSync(path);
          bytes[0] = bytes[0]! ^ 1;
          writeFileSync(path, bytes);
          expect(() => recovery.listRecoveryExecutions(f.core, workspaceId)).toThrow();
        }
        if (fault === 'Restoring') {
          // Inject the retained W7 state between owners, preserving the published generation.
          expect(
            f.core.sqlite
              .prepare(
                "UPDATE workspace_registry SET lifecycle_state='restoring' WHERE workspace_id=? AND status='active' AND lifecycle_state='active' AND active_db_generation IS NOT NULL"
              )
              .run(workspaceId).changes
          ).toBe(1);
        }
        expect(f.state(id)).toBe('active');
        const post = vi.spyOn(getControlStoreWorkerClient(), 'recoveryCapture');
        try {
          const result = await f.abandon(id);
          expect({
            status: result.status,
            state: f.state(id),
            attempts: post.mock.calls.length,
          }).toEqual({
            status: 409,
            state: 'active',
            attempts: 0,
          });
        } finally {
          post.mockRestore();
        }
      },
      120_000
    );
    // docs/core/storage.md (SQLite Layers). Include response consumption and the
    // readmission path. Compare each mode with its own small-history measurement.
    async function runSample(threads: number, unrelatedRoots: number, settled: number) {
      const f = await setup();
      const { core, app, store, dataRoot, ownerId, plantActiveCapture } = f;
      await seedRecovery(f, settled);
      const extraThreads = threads - 1;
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

      const history = store.listThreads(workspaceId);
      expect(history).toHaveLength(threads);
      for (const thread of history) {
        await retainSharedAssistantTurn(store, workspaceId, thread.id, ownerId);
        const turns = store.listThreadTurns(workspaceId, thread.id);
        expect(turns).toHaveLength(1);
        expect(turns[0]!.items.length).toBeGreaterThan(0);
      }
      seedRetired(f, settled);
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

      expect(
        core.sqlite
          .prepare("SELECT count(*) FROM control_executions WHERE id GLOB 'unrelated-closed-*'")
          .pluck()
          .get()
      ).toBe(unrelatedRoots);
      const costs: { mode: string; status: number; rows: number; replies: number[] }[] = [];
      for (const mode of ['fresh', 'closed', 'retry']) {
        const id = plantActiveCapture();
        if (mode !== 'fresh') {
          refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
          getControlStoreWorkerClient().restoreWorkspaceRecoveryClosed(dataRoot, workspaceId, {
            captureId: id,
          });
        }
        const configPath = join(dataRoot, 'workspaces', workspaceId, 'config/workspace.jsonc');
        const configBefore = readFileSync(configPath);
        const measure = async (status: number) => {
          const name = `${mode} HTTP ${status} threads=${threads} roots=${unrelatedRoots} proofs=${settled}`;
          const sample = await observeMain(f, id, async () => {
            const response = await f.abandon(id);
            const body = await response.json();
            expect(response.status, name).toBe(status);
            if (status === 200)
              expect(WorkspaceSnapshotReportSchema.parse(body)).toMatchObject({
                command: 'abandon',
                disposition: 'abandoned',
                workspaceId,
                selection: { kind: 'capture', backupId: id },
                nextAction: 'none',
              });
          });
          const { proofPaths, proofBytes, sizes, ...work } = sample;
          expect.soft(proofPaths.length, `${name} Main proof opens`).toBe(0);
          expect.soft(proofBytes, `${name} Main proof bytes`).toBe(0);
          expect.soft(work, name).toMatchObject({
            sql: { execution: 0, history: 0, captures: 0 },
            reloads: 0,
            loads: 0,
            histories: 0,
            directories: 0,
            parses: 0,
            otherSeals: 0,
          });
          if (status === 200) expect.soft(sizes, name).toHaveLength(2);
          costs.push({ mode, status, rows: sample.sql.rows, replies: sizes });
        };
        if (mode === 'retry') {
          writeFileSync(configPath, '{');
          try {
            await measure(409);
          } finally {
            writeFileSync(configPath, configBefore);
          }
          expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(false);
          expect(
            getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspaceId)
          ).toBe(true);
        }
        await measure(200);
        expect(f.state(id)).toBe('abandoned');
        expect(isScopeAdmitted(dataRoot, 'workspace', workspaceId)).toBe(true);
        expect(getControlStoreWorkerClient().isWorkspaceMutationClosed(dataRoot, workspaceId)).toBe(
          false
        );
        expect(readFileSync(configPath)).toEqual(configBefore);
        expect(
          (
            await postOperation(app, 'workspace.recovery-finish', {
              workspaceId,
              selection: { kind: 'capture', backupId: id },
            })
          ).status
        ).toBe(409);
      }
      // Check an unsupported recovery root both before and after it has a step.
      if (threads === 1 && !unrelatedRoots && !settled) {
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
        expect((await f.abandon(v2BackupId)).status).toBe(409);
        expect(f.state(v2BackupId)).toBe('active');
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
        expect(f.state(v2BackupId)).toBe('active');
      }

      await shutdownControlStoreWorkerClient();
      core.sqlite.close();
      return costs;
    }

    it('keeps public-route capture abandon flat on Main across Workspace history and 250k unrelated Core roots, and refuses unsupported recovery versions', async () => {
      const baseline = await runSample(1, 0, 0);
      for (const [threads, roots, proofs] of [
        [1, 0, 1],
        [13, 0, 0],
        [1, 250_000, 0],
        [13, 250_000, 3],
      ] as const) {
        const sample = await runSample(threads, roots, proofs);
        expect
          .soft(sample, `Main rows and worker payload bytes at ${threads}/${roots}/${proofs}`)
          .toEqual(baseline);
      }
    }, 120_000);

    it('refuses inaccessible deletion requests under the exact capture closure', async () => {
      const f = await setup();
      const { dataRoot, ownerId } = f;
      const id = f.plantActiveCapture();
      const client = getControlStoreWorkerClient();
      refuseScope(dataRoot, { scope: 'workspace', id: workspaceId, check: 'recovery' });
      client.restoreWorkspaceRecoveryClosed(dataRoot, workspaceId, { captureId: id });
      const request = createWorkspaceDeletionRequest(dataRoot, {
        workspaceId,
        requestId: randomUUID(),
        originalOwnerUserId: ownerId,
        initiatingUserId: ownerId,
        expectedRegistryRevision: 1,
        confirmation: `permanently-delete-workspace:${workspaceId}:1`,
        createdAt: new Date().toISOString(),
      });
      expect(request.phase).toBe('requested');
      const outcome = (status: number) => ({
        status,
        state: f.state(id),
        admitted: isScopeAdmitted(dataRoot, 'workspace', workspaceId),
        closed: client.isWorkspaceMutationClosed(dataRoot, workspaceId),
      });
      const refused = { status: 409, state: 'active', admitted: false, closed: true };
      expect(outcome((await f.abandon(id)).status)).toEqual(refused);

      // Losing search permission must not turn the same pending deletion into proven absence.
      const parent = join(dataRoot, 'server/exports/workspace-deletions');
      const mode = fs.lstatSync(parent).mode & 0o777;
      let status: number;
      try {
        fs.chmodSync(parent, 0o600);
        expect(() => fs.lstatSync(join(parent, workspaceId))).toThrow(
          expect.objectContaining({ code: 'EACCES' })
        );
        status = (await f.abandon(id)).status;
      } finally {
        fs.chmodSync(parent, mode);
      }
      expect(listWorkspaceDeletionRequests(dataRoot, workspaceId)).toEqual([request]);
      expect(outcome(status)).toEqual(refused);
    }, 120_000);
  });
});
