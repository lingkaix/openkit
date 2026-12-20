// openkit-test-platform: posix

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareCommunicationOwner } from '../app.js';
import { listServerAuditEvents, recordServerAuditEvent } from '../audit-events.js';
import { acquireDataRootLock, DataRootLockError } from '../bootstrap/lock.js';
import { startCapabilityCall } from '../capability/usage-ledger.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { openTestNativeWorkspace } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { CONTROL_STORE_BUDGET } from './control-store.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './control-store-worker-client.js';
import {
  bindWorkspaceSqlite,
  listExistingWorkspaceDatabaseScopes,
  openBootVerifiedWorkspaceDb,
  openCoreDb,
  openCoreDbWithIntegrityCheck,
  openExistingCoreDbWithIntegrityCheck,
  openServerOwnerReadConnection,
  openUserDb,
  openUserReadDb,
  openWorkspaceDb,
  openWorkspaceDbAtRoot,
  openWorkspaceReadDb,
  serverStoragePath,
  type UserDb,
  verifyExistingCoreBaseline,
  type WorkspaceDb,
} from './db.js';
import { coreDbPath, ensureLayout, userDbPath, workspaceDbPath } from './fs-layout.js';
import {
  applyMigrations,
  applyScopedMigrations,
  listAppliedNativeMigrationIds,
  ServerOwnerAdmissionError,
} from './migrate.js';
import { verifyAndMigrateExistingScopedDatabases } from './workspace-storage-migration.js';

/**
 * Creates an isolated data root for scoped database tests.
 *
 * @returns Absolute temporary data-root path.
 */
function createDataRoot(): string {
  return mkdtempSync(join(tmpdir(), 'openkit-scoped-db-'));
}

/**
 * Writes a valid SQLite database without applying any of the boot scan's migrations.
 *
 * VACUUM creates the database header and pages without adding a table or migration ledger.
 * A zero-byte file would instead represent missing established Workspace authority.
 *
 * @param scopedDb Fresh User or Workspace database to initialize.
 */
function initializeUnmigratedScopedDb(scopedDb: UserDb | WorkspaceDb): void {
  const { scope, sqlite } = scopedDb;
  sqlite.exec('VACUUM');
  expect(statSync(sqlite.name).size).toBeGreaterThan(0);
  expect(sqlite.prepare('PRAGMA quick_check').pluck().get()).toBe('ok');
  expect(listTables(sqlite)).toEqual([]);
  expect(listMigrationIds(sqlite, scope)).toEqual([]);
}

describe('AD1 Core baseline admission', () => {
  it.each([false, true])('refuses missing or empty established Core (empty=%s)', async (empty) => {
    const root = createDataRoot();
    const path = coreDbPath(root);
    try {
      ensureLayout(root);
      if (empty) writeFileSync(path, '');
      const originalFiles = readdirSync(dirname(path));
      await expect(verifyExistingCoreBaseline(root)).rejects.toMatchObject({
        code: 'migration_unsupported_core',
        message: expect.stringContaining('A fresh v0.2.0 installation is required.'),
      });
      expect(readdirSync(dirname(path))).toEqual(originalFiles);
      if (empty) expect(statSync(path).size).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: 'missing ledger',
      change: 'DROP TABLE __drizzle_migrations',
    },
    {
      name: 'predecessor hash at the same journal time',
      change: "UPDATE __drizzle_migrations SET hash = 'predecessor-sql'",
    },
    {
      name: 'duplicate baseline',
      change: `INSERT INTO __drizzle_migrations (hash, created_at)
               SELECT hash, created_at FROM __drizzle_migrations`,
    },
    {
      name: 'required index missing under the original ledger',
      change: 'DROP INDEX audit_events_request_idx',
    },
  ])('refuses $name without changing canonical SQLite files', async ({ change }) => {
    const root = createDataRoot();
    const path = coreDbPath(root);
    const core = openCoreDb(root);
    try {
      applyMigrations(core);
      core.sqlite.exec(change);
    } finally {
      core.sqlite.close();
    }

    try {
      const original = readFileSync(path);
      const originalFiles = readdirSync(dirname(path));
      await expect(verifyExistingCoreBaseline(root)).rejects.toMatchObject({
        code: 'migration_unsupported_core',
        message: expect.stringContaining('A fresh v0.2.0 installation is required.'),
      });
      expect(readFileSync(path)).toEqual(original);
      expect(readdirSync(dirname(path))).toEqual(originalFiles);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('verifies a released Core baseline committed only in WAL', async () => {
    const root = createDataRoot();
    const path = coreDbPath(root);
    const core = openCoreDb(root);
    try {
      core.sqlite.pragma('wal_autocheckpoint = 0');
      const beforeDDL = readFileSync(path);
      applyMigrations(core);
      const committedWal = readFileSync(`${path}-wal`);
      expect(readFileSync(path)).toEqual(beforeDDL);
      await expect(verifyExistingCoreBaseline(root)).resolves.toBeUndefined();
      expect(readFileSync(path)).toEqual(beforeDDL);
      expect(readFileSync(`${path}-wal`)).toEqual(committedWal);
    } finally {
      core.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('scoped storage databases', () => {
  it('refuses a mixed Workspace layout at the current marker and preserves both trees', async () => {
    const root = createDataRoot();
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const userId = 'usr_00000000-0000-700b-b58e-9990ce93a2d2';
    const nestedPath = join(
      root,
      'users',
      userId,
      'workspaces',
      workspaceId,
      'db',
      'workspace.sqlite'
    );
    const markerPath = join(root, 'server', 'layout.json');
    try {
      ensureLayout(root);
      const workspace = openWorkspaceDb(root, workspaceId);
      try {
        applyScopedMigrations(workspace);
      } finally {
        workspace.sqlite.close();
      }
      mkdirSync(dirname(nestedPath), { recursive: true });
      writeFileSync(nestedPath, 'retained predecessor bytes');
      const currentPath = workspaceDbPath(root, workspaceId);
      const currentBytes = readFileSync(currentPath);
      const markerBytes = readFileSync(markerPath);

      await expect(verifyAndMigrateExistingScopedDatabases(root)).rejects.toThrow(
        /Unsupported owner-nested Workspace tree/
      );
      expect(readFileSync(markerPath)).toEqual(markerBytes);
      expect(readFileSync(currentPath)).toEqual(currentBytes);
      expect(readFileSync(nestedPath, 'utf8')).toBe('retained predecessor bytes');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('opens only the canonical physical User reader scope', () => {
    const root = createDataRoot();
    const linkedFileRoot = createDataRoot();
    const linkedAncestorRoot = createDataRoot();
    const userId = 'usr_00000000-0000-700b-b58e-9990ce93a2d2';
    const path = userDbPath(root, userId);
    try {
      const writer = openUserDb(root, userId);
      try {
        writer.sqlite.exec(
          "CREATE TABLE user_reader_marker (value TEXT NOT NULL); INSERT INTO user_reader_marker VALUES ('canonical')"
        );
      } finally {
        writer.sqlite.close();
      }
      const reader = openUserReadDb(root, userId);
      try {
        expect(reader).toMatchObject({ scope: 'user', dataRoot: root, userId });
        expect(reader.sqlite.readonly).toBe(true);
        expect(reader.sqlite.pragma('query_only', { simple: true })).toBe(1);
        expect(reader.sqlite.pragma('busy_timeout', { simple: true })).toBe(5);
        expect(reader.sqlite.prepare('SELECT value FROM user_reader_marker').pluck().get()).toBe(
          'canonical'
        );
      } finally {
        reader.sqlite.close();
      }

      const linkedFile = userDbPath(linkedFileRoot, userId);
      mkdirSync(dirname(linkedFile), { recursive: true });
      symlinkSync(path, linkedFile, 'file');
      mkdirSync(join(linkedAncestorRoot, 'users'), { recursive: true });
      symlinkSync(join(root, 'users', userId), join(linkedAncestorRoot, 'users', userId), 'dir');
      const readAlias = (dataRoot: string) => {
        const alias = openUserReadDb(dataRoot, userId);
        try {
          return alias.sqlite.prepare('SELECT value FROM user_reader_marker').pluck().get();
        } finally {
          alias.sqlite.close();
        }
      };
      expect.soft(() => readAlias(linkedFileRoot)).toThrow();
      expect.soft(() => readAlias(linkedAncestorRoot)).toThrow();
    } finally {
      for (const dataRoot of [root, linkedFileRoot, linkedAncestorRoot])
        rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('opens an existing Workspace reader as query-only with the bounded Main lock wait', () => {
    const root = createDataRoot();
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const writer = openWorkspaceDb(root, workspaceId);
    let reader: WorkspaceDb | undefined;
    try {
      applyScopedMigrations(writer);
      reader = openWorkspaceReadDb(root, workspaceId);
      expect(reader).toMatchObject({ scope: 'workspace', dataRoot: root, workspaceId });
      expect(reader.sqlite.readonly).toBe(true);
      expect(reader.sqlite.pragma('query_only', { simple: true })).toBe(1);
      expect(reader.sqlite.pragma('busy_timeout', { simple: true })).toBe(5);
    } finally {
      reader?.sqlite.close();
      writer.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('binds Workspace ORM reads and transactions to the supplied connection without hiding raw writes', () => {
    const root = createDataRoot();
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const original = openWorkspaceDb(root, workspaceId);
    const sqlite = original.sqlite;
    try {
      applyScopedMigrations(original);
      sqlite.exec('CREATE TEMP TABLE binding_marker (value TEXT NOT NULL)');
      const before = sqlite.serialize();
      const bound = bindWorkspaceSqlite(sqlite, root, workspaceId);
      expect(bound).toMatchObject({ scope: 'workspace', dataRoot: root, workspaceId });
      expect(bound.sqlite).toBe(sqlite);
      expect(sqlite.inTransaction).toBe(false);
      expect(sqlite.serialize()).toEqual(before);
      const refusal = new Error('Roll back the supplied binding transaction.');
      let caught: unknown;
      try {
        sqlite.transaction(() => {
          sqlite.prepare('INSERT INTO binding_marker VALUES (?)').run('raw before ORM use');
          expect(bound.db.all(sql`SELECT value FROM binding_marker`)).toEqual([
            { value: 'raw before ORM use' },
          ]);
          expect(bound.db.query.workspaceMaterials.findMany().sync()).toEqual([]);
          bound.db.run(sql`INSERT INTO binding_marker VALUES ('ORM in raw transaction')`);
          expect(sqlite.prepare('SELECT value FROM binding_marker').all()).toEqual([
            { value: 'raw before ORM use' },
            { value: 'ORM in raw transaction' },
          ]);
          throw refusal;
        })();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(refusal);
      expect(sqlite.inTransaction).toBe(false);
      expect(sqlite.prepare('SELECT value FROM binding_marker').all()).toEqual([]);
      expect(sqlite.serialize()).toEqual(before);

      bound.db.transaction((tx) => {
        tx.run(sql`INSERT INTO binding_marker VALUES ('ORM committed')`);
        expect(sqlite.prepare('SELECT value FROM binding_marker').get()).toEqual({
          value: 'ORM committed',
        });
      });
      expect(() =>
        bound.db.transaction((tx) => {
          tx.run(sql`INSERT INTO binding_marker VALUES ('ORM rolled back')`);
          throw refusal;
        })
      ).toThrow(refusal);
      const { db } = bound;
      expect(bound.db).toBe(db);
      expect({ ...bound }.db).toBe(db);
      expect(db.all(sql`SELECT value FROM binding_marker`)).toEqual([{ value: 'ORM committed' }]);
      expect(sqlite.inTransaction).toBe(false);
    } finally {
      sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('T1 reopens the native Workspace baseline under FULL without changing its closed column contract', () => {
    const root = createDataRoot();
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    let db = openWorkspaceDb(root, workspaceId);
    try {
      applyScopedMigrations(db);
      const tables = listTables(db.sqlite).filter((name) =>
        ['control_execution_steps', 'control_executions'].includes(name)
      );
      expect(tables).toEqual(['control_execution_steps', 'control_executions']);
      const before = db.sqlite.serialize();
      db.sqlite.close();
      db = openBootVerifiedWorkspaceDb(root, workspaceId);
      expect(db.sqlite.pragma('synchronous', { simple: true })).toBe(2);
      expect(db.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(tableColumns(db.sqlite, 'control_executions')).toEqual([
        'id',
        'schema_version',
        'owner_json',
        'work_id',
        'definition_version',
        'input_fingerprint',
        'phase',
        'revision',
        'terminal_cause',
        'exclusion_refs_json',
        'span_json',
      ]);
      expect(tableColumns(db.sqlite, 'control_execution_steps')).toEqual([
        'execution_id',
        'step_id',
        'schema_version',
        'ordinal',
        'parent_step_id',
        'state',
        'invocation_id',
        'control_json',
        'invocation_json',
        'span_json',
        'inspected_execution_id',
        'inspected_step_id',
      ]);
      expect(db.sqlite.serialize().equals(before)).toBe(true);
    } finally {
      if (db.sqlite.open) db.sqlite.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'openCoreDb', open: openCoreDb },
    { name: 'openCoreDbWithIntegrityCheck', open: openCoreDbWithIntegrityCheck },
    {
      name: 'openExistingCoreDbWithIntegrityCheck',
      create: openCoreDb,
      open: (dataRoot: string) => {
        ensureLayout(dataRoot);
        return openExistingCoreDbWithIntegrityCheck(dataRoot);
      },
    },
    {
      name: 'openUserDb',
      open: (dataRoot: string) => openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b'),
    },
    {
      name: 'openWorkspaceDb',
      open: (dataRoot: string) =>
        openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201'),
    },
    {
      name: 'openBootVerifiedWorkspaceDb',
      create: (dataRoot: string) => {
        return openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
      },
      open: async (dataRoot: string) => {
        await verifyAndMigrateExistingScopedDatabases(dataRoot);
        return openBootVerifiedWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
      },
    },
    {
      name: 'openWorkspaceDbAtRoot',
      open: (dataRoot: string) =>
        openWorkspaceDbAtRoot({
          dataRoot,
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          workspaceRoot: join(dataRoot, 'workspaces', '.staging', 'full-reopen'),
        }),
    },
  ])('keeps FULL synchronization on creation and WAL reopen through $name', async (factory) => {
    const dataRoot = createDataRoot();
    let sqlite: UserDb['sqlite'] | undefined;
    try {
      const created = await (factory.create ?? factory.open)(dataRoot);
      sqlite = created.sqlite;
      expect(sqlite.inTransaction).toBe(false);
      expect(sqlite.pragma('synchronous', { simple: true }), 'fresh connection FULL').toBe(2);
      if (created.scope === 'core') applyMigrations(created);
      else applyScopedMigrations(created);
      expect(sqlite.inTransaction).toBe(false);
      expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(sqlite.pragma('synchronous', { simple: true }), 'migrated connection FULL').toBe(2);
      const retainedMigrations = sqlite
        .prepare('SELECT * FROM __drizzle_migrations ORDER BY id')
        .all();
      expect(retainedMigrations.length).toBeGreaterThan(0);
      const expectedPath = sqlite.name;
      sqlite.close();
      sqlite = undefined;

      sqlite = (await factory.open(dataRoot)).sqlite;
      // Read the returned connection before any migration can mask its connection-local policy.
      expect(sqlite.name).toBe(expectedPath);
      expect(sqlite.inTransaction).toBe(false);
      const reopenedMigrations = sqlite
        .prepare('SELECT * FROM __drizzle_migrations ORDER BY id')
        .all();
      expect(reopenedMigrations).toEqual(retainedMigrations);
      expect(sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(sqlite.pragma('synchronous', { simple: true }), 'reopened connection FULL').toBe(2);
    } finally {
      if (sqlite?.open) sqlite.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it('opens and migrates a user-scoped SQLite database with User command and Audit authority', () => {
    const dataRoot = createDataRoot();
    const userDb = openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');

    try {
      applyScopedMigrations(userDb);
      applyScopedMigrations(userDb);

      const tables = listTables(userDb.sqlite);

      expect(
        statSync(userDbPath(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b')).isFile()
      ).toBe(true);
      expect(tables).toEqual([
        '__drizzle_migrations',
        'audit_events',
        'idempotency_requests',
        'permission_decisions',
        'receipt_prune_horizon',
        'thread_read_receipts',
        'vault_grants',
        'vault_references',
      ]);
      expect(listMigrationIds(userDb.sqlite, 'user')).toEqual(['user_0000_baseline']);
    } finally {
      userDb.sqlite.close();
    }
  });

  it('opens and migrates a workspace-scoped SQLite database', () => {
    const dataRoot = createDataRoot();
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    const expectedPath = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-73c3-900f-8d310e4ba201',
      'db',
      'ws_ws_00000000-0000-73c3-900f-8d310e4ba201.gen_1.sqlite'
    );

    try {
      applyScopedMigrations(workspaceDb);
      applyScopedMigrations(workspaceDb);

      const tables = listTables(workspaceDb.sqlite);

      expect(workspaceDbPath(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201')).toBe(
        expectedPath
      );
      expect(statSync(expectedPath).isFile()).toBe(true);
      expect(workspaceDb).not.toHaveProperty('userId');
      expect(
        existsSync(
          join(
            dataRoot,
            'users',
            'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
            'workspaces',
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            'db',
            'workspace.sqlite'
          )
        )
      ).toBe(false);
      expect(tables).toEqual([
        '__drizzle_migrations',
        'artifact_reviews',
        'artifact_version_heads', // SUP-GROK18-CLASS-1212: History owns the accepted version.
        'audit_events',
        'backend_workspace_handles',
        'capability_calls',
        'control_execution_steps',
        'control_executions',
        'control_product_entries',
        'control_threads',
        'control_turns',
        'control_work_observations',
        'control_workspaces',
        'evaluation_candidate_sets',
        'evidence_bundles',
        'generative_presentations',

        'goal_card_tasks',
        'goal_cards',
        'goal_plan_versions',
        'goals',
        'idempotency_requests',
        'knowledge_notebook_heads',
        'knowledge_notebook_proposals',
        'lifecycle_original_commits',
        'mcp_tool_schema_snapshots',
        'pending_requests',
        'permission_decisions',
        'receipt_prune_horizon',
        'recurring_occurrences',
        'recurring_schedules',
        'resolved_agent_setups',
        'runtime_evidence',
        'staged_workspace_reviews',
        'thread_material_bindings',
        'usage_records',
        'vault_grants',
        'vault_references',
        'vault_use_records',
        'worker_output_manifests',
        'worker_turn_checkpoints',
        'workspace_apply_plans',
        'workspace_apply_results',
        'workspace_capture_records',
        'workspace_change_sets',
        'workspace_filesystem_staging_roots',
        'workspace_input_snapshots',
        'workspace_invitations',
        'workspace_material_revisions',
        'workspace_materialization_records',
        'workspace_materials',
        'workspace_members',
        'workspace_quarantine_records',
        'workspace_reconciliation_records',

        'workspace_snapshot_collections',
        'workspace_snapshot_cursors',
        'workspace_work_inputs',
      ]);
      expect(listMigrationIds(workspaceDb.sqlite, 'workspace')).toEqual([
        'workspace_0000_baseline',
        'workspace_0001_external_agent_requester_kind',
      ]);
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it.each(['workspaces', 'workspace-root'] as const)(
    'refuses a linked %s boundary on Workspace open',
    (boundary) => {
      const dataRoot = createDataRoot();
      const outside = createDataRoot();
      const workspaces = join(dataRoot, 'workspaces');
      if (boundary === 'workspace-root') mkdirSync(workspaces);
      symlinkSync(
        outside,
        boundary === 'workspaces'
          ? workspaces
          : join(workspaces, 'ws_00000000-0000-73c3-900f-8d310e4ba201'),
        'dir'
      );
      expect(() => openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201')).toThrow(
        /symbolic link/
      );
      expect(readdirSync(outside)).toEqual([]);
    }
  );

  it.each(['workspaces', 'workspace-root'] as const)(
    'refuses a non-directory %s boundary on Workspace open',
    (boundary) => {
      const dataRoot = createDataRoot();
      const workspaces = join(dataRoot, 'workspaces');
      if (boundary === 'workspace-root') mkdirSync(workspaces);
      writeFileSync(
        boundary === 'workspaces'
          ? workspaces
          : join(workspaces, 'ws_00000000-0000-73c3-900f-8d310e4ba201'),
        'retained bytes'
      );
      expect(() => openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201')).toThrow(
        /must be a directory/
      );
    }
  );

  it('opens a Workspace without repeating boot verification of unrelated records', () => {
    const dataRoot = createDataRoot();
    ensureLayout(dataRoot);
    const violation = join(
      dataRoot,
      'users',
      'usr_00000000-0000-700b-b58e-9990ce93a2d2',
      'workspaces'
    );
    mkdirSync(violation, { recursive: true });
    expect(() => ensureLayout(dataRoot)).toThrow(/Unsupported owner-nested Workspace tree/);
    const db = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    try {
      expect(db.sqlite.prepare('SELECT 1 AS ready').get()).toEqual({ ready: 1 });
    } finally {
      db.sqlite.close();
    }
    expect(() => ensureLayout(dataRoot)).toThrow(/Unsupported owner-nested Workspace tree/);
  });

  it('reopens only an existing boot-verified Workspace database without creating layout', () => {
    const dataRoot = createDataRoot();
    const created = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    created.sqlite.close();

    const reopened = openBootVerifiedWorkspaceDb(
      dataRoot,
      'ws_00000000-0000-73c3-900f-8d310e4ba201'
    );
    reopened.sqlite.close();

    expect(() =>
      openBootVerifiedWorkspaceDb(dataRoot, 'ws_00000000-0000-7490-845b-dcfa3ee49925')
    ).toThrow();
    expect(
      existsSync(join(dataRoot, 'workspaces', 'ws_00000000-0000-7490-845b-dcfa3ee49925'))
    ).toBe(false);
  });

  it('discovers only published Workspace scopes and preserves staging bytes', () => {
    const dataRoot = createDataRoot();
    const created = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    created.sqlite.close();
    const stagingRoot = join(dataRoot, 'workspaces', '.staging');
    const stagedChild = join(stagingRoot, 'ws_00000000-0000-7a13-853c-5d52c0c5884f');
    const sentinel = Buffer.from([0, 1, 127, 255]);
    mkdirSync(stagedChild, { recursive: true });
    writeFileSync(join(stagedChild, 'sentinel'), sentinel);

    const scopes = listExistingWorkspaceDatabaseScopes(dataRoot);
    expect(scopes).toEqual([{ workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201' }]);
    for (const { workspaceId } of scopes) {
      const reopened = openBootVerifiedWorkspaceDb(dataRoot, workspaceId);
      reopened.sqlite.close();
    }

    expect(readdirSync(stagingRoot)).toEqual(['ws_00000000-0000-7a13-853c-5d52c0c5884f']);
    expect(readdirSync(stagedChild)).toEqual(['sentinel']);
    expect(readFileSync(join(stagedChild, 'sentinel'))).toEqual(sentinel);
    expect(existsSync(join(stagingRoot, 'db'))).toBe(false);
  });

  it('keeps a real Workspace with a missing database discoverable and refuses its open', () => {
    const dataRoot = createDataRoot();
    const workspaceRoot = join(dataRoot, 'workspaces', 'ws_00000000-0000-7490-845b-dcfa3ee49925');
    mkdirSync(workspaceRoot, { recursive: true });

    expect(listExistingWorkspaceDatabaseScopes(dataRoot)).toEqual([
      { workspaceId: 'ws_00000000-0000-7490-845b-dcfa3ee49925' },
    ]);
    expect(() =>
      openBootVerifiedWorkspaceDb(dataRoot, 'ws_00000000-0000-7490-845b-dcfa3ee49925')
    ).toThrow();
    expect(readdirSync(workspaceRoot)).toEqual([]);
  });

  it.each(['missing', 'corrupt'] as const)(
    'contains a %s registered Workspace database without replacing authority or blocking its sibling',
    async (fault) => {
      const dataRoot = createDataRoot();
      const workspaceId = 'ws_00000000-0000-7490-845b-dcfa3ee49925';
      const siblingId = 'ws_00000000-0000-7a13-853c-5d52c0c5884f';
      const coreDb = openCoreDb(dataRoot);
      try {
        applyMigrations(coreDb);
        const ownerUserId = ensureLocalUser(coreDb);
        const workspaceDb = openWorkspaceDb(dataRoot, workspaceId);
        applyScopedMigrations(workspaceDb);
        workspaceDb.sqlite.close();
        recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId });
        recordWorkspaceOwnerMembership({ coreDb, workspaceId: siblingId, ownerUserId });
        rmSync(workspaceDbPath(dataRoot, siblingId));
        const sibling = openWorkspaceDb(dataRoot, siblingId);
        initializeUnmigratedScopedDb(sibling);
        sibling.sqlite.close();
        const registrations = coreDb.sqlite
          .prepare('SELECT * FROM workspace_registry ORDER BY workspace_id')
          .all();
        const databasePath = workspaceDbPath(dataRoot, workspaceId);
        const retainedPath = join(dataRoot, 'workspaces', workspaceId, 'retained-evidence.txt');
        const retained = Buffer.from('Keep the existing Workspace evidence.');
        writeFileSync(retainedPath, retained);
        const corruptBytes = Buffer.from('Not a SQLite database; preserve the damaged authority.');
        rmSync(`${databasePath}-wal`, { force: true });
        rmSync(`${databasePath}-shm`, { force: true });
        if (fault === 'missing') rmSync(databasePath);
        else writeFileSync(databasePath, corruptBytes);

        // A local integrity failure must not abort verification of a healthy sibling.
        await expect(verifyAndMigrateExistingScopedDatabases(dataRoot)).resolves.toBeUndefined();
        if (fault === 'missing') {
          expect(existsSync(databasePath)).toBe(false);
          expect(readdirSync(dirname(databasePath))).toEqual([]);
        } else {
          expect(readFileSync(databasePath)).toEqual(corruptBytes);
          expect(readdirSync(dirname(databasePath))).toEqual([basename(databasePath)]);
        }
        const reopened = openBootVerifiedWorkspaceDb(dataRoot, siblingId);
        try {
          expect(listTables(reopened.sqlite)).toContain('idempotency_requests');
          expect(reopened.sqlite.prepare('PRAGMA quick_check').pluck().get()).toBe('ok');
        } finally {
          reopened.sqlite.close();
        }
        expect(
          coreDb.sqlite.prepare('SELECT * FROM workspace_registry ORDER BY workspace_id').all()
        ).toEqual(registrations);
        expect(readFileSync(retainedPath)).toEqual(retained);
        expect(
          coreDb.sqlite
            .prepare('SELECT status FROM workspace_registry WHERE workspace_id = ?')
            .pluck()
            .get(workspaceId)
        ).toBe('active');
      } finally {
        coreDb.sqlite.close();
        rmSync(dataRoot, { recursive: true, force: true });
      }
    }
  );

  it('migrates real scoped databases without treating Workspace staging as a scope', async () => {
    const dataRoot = createDataRoot();
    const created = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    initializeUnmigratedScopedDb(created);
    created.sqlite.close();
    const stagingRoot = join(dataRoot, 'workspaces', '.staging');
    const stagedChild = join(stagingRoot, 'ws_00000000-0000-7a13-853c-5d52c0c5884f');
    const sentinel = Buffer.from([0, 1, 127, 255]);
    mkdirSync(stagedChild, { recursive: true });
    writeFileSync(join(stagedChild, 'sentinel'), sentinel);
    // The reserved container name applies only to Workspace discovery.
    const userDb = openUserDb(dataRoot, '.staging');
    initializeUnmigratedScopedDb(userDb);
    userDb.sqlite.close();

    await verifyAndMigrateExistingScopedDatabases(dataRoot);

    expect(readdirSync(stagingRoot)).toEqual(['ws_00000000-0000-7a13-853c-5d52c0c5884f']);
    expect(readdirSync(stagedChild)).toEqual(['sentinel']);
    expect(readFileSync(join(stagedChild, 'sentinel'))).toEqual(sentinel);
    expect(existsSync(join(stagingRoot, 'db'))).toBe(false);
    const workspaceDb = openBootVerifiedWorkspaceDb(
      dataRoot,
      'ws_00000000-0000-73c3-900f-8d310e4ba201'
    );
    const migratedUserDb = openUserDb(dataRoot, '.staging');
    try {
      expect(listMigrationIds(workspaceDb.sqlite, 'workspace')).toEqual([
        'workspace_0000_baseline',
        'workspace_0001_external_agent_requester_kind',
      ]);
      expect(listMigrationIds(migratedUserDb.sqlite, 'user')).toEqual(['user_0000_baseline']);
    } finally {
      workspaceDb.sqlite.close();
      migratedUserDb.sqlite.close();
    }
  });

  it('stores the three Material authorities with their native graph and binding uniqueness', () => {
    const dataRoot = createDataRoot();
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');

    try {
      applyScopedMigrations(workspaceDb);

      expect(
        workspaceDb.sqlite
          .prepare('PRAGMA table_info(workspace_materials)')
          .all()
          .map((column) => (column as { name: string }).name)
      ).toEqual([
        'workspace_id',
        'material_id',
        'title',
        'kind',
        'current_revision_id',
        'sensitivity',
        'last_mutation_request_id',
        'created_at',
        'updated_at',
      ]);
      expect(
        workspaceDb.sqlite
          .prepare('PRAGMA table_info(workspace_material_revisions)')
          .all()
          .map((column) => (column as { name: string }).name)
      ).toEqual([
        'workspace_id',
        'material_id',
        'revision_id',
        'parent_revision_id',
        'media_type',
        'content_digest',
        'content',
        'author_id',
        'created_by_request_id',
        'created_at',
        'judgements',
      ]);
      expect(
        workspaceDb.sqlite
          .prepare('PRAGMA table_info(thread_material_bindings)')
          .all()
          .map((column) => (column as { name: string }).name)
      ).toEqual([
        'workspace_id',
        'thread_id',
        'material_id',
        'binding_state',
        'latest_queued_revision_id',
        'inclusion_state',
        'last_mutation_request_id',
        'created_at',
        'updated_at',
      ]);

      const insertMaterial = workspaceDb.sqlite.prepare(
        `INSERT INTO workspace_materials (
           workspace_id, material_id, title, kind, current_revision_id, sensitivity,
           last_mutation_request_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'markdown', NULL, 'internal', ?, ?, ?)`
      );
      const timestamp = '2026-07-18T00:00:00.000Z';
      for (const materialId of [
        'mat_00000000-0000-780b-aa01-5f7fb6dd4093',
        'mat_00000000-0000-7ab0-b20c-4dc5a61a957a',
        'mat_00000000-0000-7f5d-9d10-61611f2ff771',
        'mat_00000000-0000-767f-bbad-a40ec391166e',
      ]) {
        insertMaterial.run(
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          materialId,
          materialId,
          `req_${materialId}`,
          timestamp,
          timestamp
        );
      }

      const insertRevision = workspaceDb.sqlite.prepare(
        `INSERT INTO workspace_material_revisions (
           workspace_id, material_id, revision_id, parent_revision_id, media_type,
           content_digest, content, author_id, created_by_request_id, created_at
         ) VALUES (?, 'mat_00000000-0000-780b-aa01-5f7fb6dd4093', ?, ?, 'text/markdown', ?, ?, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b', ?, ?)`
      );
      insertRevision.run(
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        'rev_root',
        null,
        `sha256:${'a'.repeat(64)}`,
        'root',
        'req_root',
        timestamp
      );
      expect(() =>
        insertRevision.run(
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'rev_other_root',
          null,
          `sha256:${'b'.repeat(64)}`,
          'other root',
          'req_other_root',
          timestamp
        )
      ).toThrow(/UNIQUE constraint failed/);
      insertRevision.run(
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        'rev_child',
        'rev_root',
        `sha256:${'c'.repeat(64)}`,
        'child',
        'req_child',
        timestamp
      );
      expect(() =>
        insertRevision.run(
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'rev_other_child',
          'rev_root',
          `sha256:${'d'.repeat(64)}`,
          'other child',
          'req_other_child',
          timestamp
        )
      ).toThrow(/UNIQUE constraint failed/);

      const insertBinding = workspaceDb.sqlite.prepare(
        `INSERT INTO thread_material_bindings (
           workspace_id, thread_id, material_id, binding_state, latest_queued_revision_id,
           inclusion_state, last_mutation_request_id, created_at, updated_at
         ) VALUES ('ws_00000000-0000-73c3-900f-8d310e4ba201', 'th_00000000-0000-7267-800d-a65e1b6a22d7', ?, ?, NULL, 'included', ?, ?, ?)`
      );
      insertBinding.run(
        'mat_00000000-0000-780b-aa01-5f7fb6dd4093',
        'unbound',
        'req_unbound_1',
        timestamp,
        timestamp
      );
      insertBinding.run(
        'mat_00000000-0000-7ab0-b20c-4dc5a61a957a',
        'unbound',
        'req_unbound_2',
        timestamp,
        timestamp
      );
      insertBinding.run(
        'mat_00000000-0000-7f5d-9d10-61611f2ff771',
        'bound',
        'req_bound_1',
        timestamp,
        timestamp
      );
      expect(() =>
        insertBinding.run(
          'mat_00000000-0000-767f-bbad-a40ec391166e',
          'bound',
          'req_bound_2',
          timestamp,
          timestamp
        )
      ).toThrow(/UNIQUE constraint failed/);
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('stores current Goal shapes and no retired steering authority', () => {
    const workspaceDb = openWorkspaceDb(
      createDataRoot(),
      'ws_00000000-0000-73c3-900f-8d310e4ba201'
    );
    try {
      applyScopedMigrations(workspaceDb);
      expect(tableColumns(workspaceDb.sqlite, 'pending_user_turn_records')).toEqual([]);
      expect(tableColumns(workspaceDb.sqlite, 'steering_terminal_outcomes')).toEqual([]);
      expect(tableColumns(workspaceDb.sqlite, 'goals')).toEqual([
        'goal_id',
        'thread_id',
        'payload_json',
        'schema_version',
      ]);
      expect(tableColumns(workspaceDb.sqlite, 'goal_cards')).toEqual([
        'card_id',
        'goal_id',
        'payload_json',
        'schema_version',
      ]);
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('rejects scoped database path escapes', () => {
    const dataRoot = createDataRoot();

    expect(() => userDbPath(dataRoot, '../usr_00000000-0000-7e68-8ab1-8dcac1be1b5b')).toThrow(
      /parent-directory escapes/
    );
    expect(() => workspaceDbPath(dataRoot, '../ws_00000000-0000-73c3-900f-8d310e4ba201')).toThrow(
      /parent-directory escapes/
    );
  });

  it.each([
    {
      scope: 'Core',
      path: (dataRoot: string) => coreDbPath(dataRoot),
      quarantine: (dataRoot: string) => join(dataRoot, 'server', 'quarantine'),
      verify: (dataRoot: string) => openCoreDbWithIntegrityCheck(dataRoot).sqlite.close(),
    },
    {
      scope: 'User',
      path: (dataRoot: string) => userDbPath(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b'),
      quarantine: (dataRoot: string) =>
        join(dataRoot, 'users', 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b', 'quarantine'),
      verify: (dataRoot: string) => verifyAndMigrateExistingScopedDatabases(dataRoot),
    },
  ])(
    'keeps corrupt $scope authority closed at its owning scope',
    async ({ scope, path, quarantine, verify }) => {
      const dataRoot = createDataRoot();
      // Publish the current layout and marker before the corrupt placeholder exists.
      ensureLayout(dataRoot);
      const dbPath = path(dataRoot);
      const originalBytes = Buffer.from(`not sqlite: ${dbPath}`);
      mkdirSync(dirname(dbPath), { recursive: true });
      writeFileSync(dbPath, originalBytes);

      if (scope === 'Core') {
        expect(() => verify(dataRoot)).toThrow(/SQLite integrity check failed/);
      } else {
        const siblingId = 'usr_00000000-0000-7000-8000-000000000002';
        const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
        const sibling = openUserDb(dataRoot, siblingId);
        initializeUnmigratedScopedDb(sibling);
        sibling.sqlite.close();
        const workspace = openWorkspaceDb(dataRoot, workspaceId);
        initializeUnmigratedScopedDb(workspace);
        workspace.sqlite.close();
        await expect(verify(dataRoot)).resolves.toBeUndefined();
        expect(() =>
          openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b').sqlite.close()
        ).toThrow();
        const healthyUser = openUserDb(dataRoot, siblingId);
        const healthyWorkspace = openBootVerifiedWorkspaceDb(dataRoot, workspaceId);
        try {
          expect(listTables(healthyUser.sqlite)).toContain('idempotency_requests');
          expect(listTables(healthyWorkspace.sqlite)).toContain('idempotency_requests');
        } finally {
          healthyUser.sqlite.close();
          healthyWorkspace.sqlite.close();
        }
      }
      expect(readFileSync(dbPath)).toEqual(originalBytes);
      expect(readdirSync(dirname(dbPath))).toEqual([basename(dbPath)]);
      expect(existsSync(quarantine(dataRoot))).toBe(false);
    }
  );

  it('recovers a valid hot rollback journal before checking Core database integrity', () => {
    const dataRoot = createDataRoot();
    const dbPath = coreDbPath(dataRoot);
    const initialized = openCoreDb(dataRoot);
    applyMigrations(initialized);
    const originalHash = initialized.sqlite
      .prepare('SELECT hash FROM __drizzle_migrations')
      .pluck()
      .get();
    initialized.sqlite.close();
    const crashed = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import Database from 'better-sqlite3';
const sqlite = new Database(process.argv[1]);
// This fault needs a rollback journal even when owned connections default to WAL.
sqlite.pragma('journal_mode = DELETE');
sqlite.exec('BEGIN IMMEDIATE');
sqlite.prepare('UPDATE __drizzle_migrations SET hash = ?').run('uncommitted-crash-write');
process.kill(process.pid, 'SIGKILL');`,
        dbPath,
      ],
      { cwd: process.cwd(), encoding: 'utf8' }
    );

    expect(crashed.signal).toBe('SIGKILL');
    expect(existsSync(`${dbPath}-journal`)).toBe(true);

    const coreDb = openCoreDbWithIntegrityCheck(dataRoot);
    try {
      expect(coreDb.sqlite.prepare('SELECT hash FROM __drizzle_migrations').pluck().get()).toBe(
        originalHash
      );
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('migrates healthy existing scoped databases during boot scan', async () => {
    const dataRoot = createDataRoot();
    const initialUserDb = openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');
    initializeUnmigratedScopedDb(initialUserDb);
    initialUserDb.sqlite.close();
    const initialWorkspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    initializeUnmigratedScopedDb(initialWorkspaceDb);
    initialWorkspaceDb.sqlite.close();

    await verifyAndMigrateExistingScopedDatabases(dataRoot);

    const userDb = openUserDb(dataRoot, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');

    try {
      expect(listMigrationIds(userDb.sqlite, 'user')).toEqual(['user_0000_baseline']);
      expect(listMigrationIds(workspaceDb.sqlite, 'workspace')).toEqual([
        'workspace_0000_baseline',
        'workspace_0001_external_agent_requester_kind',
      ]);
    } finally {
      userDb.sqlite.close();
      workspaceDb.sqlite.close();
    }
  });

  it('recovers running capability calls during boot workspace scan', async () => {
    const dataRoot = createDataRoot();
    const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');

    try {
      applyScopedMigrations(workspaceDb);
      await openTestNativeWorkspace(workspaceDb);
      await startCapabilityCall({
        authorityActor: { kind: 'user', id: 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b' },
        callId: 'cap_00000000-0000-7800-b75d-def690d8fb88',
        capabilityId: 'llm.responses',
        family: 'llm',
        operation: 'responses.create',
        redactionClass: 'metadata-only',
        requestId: '00000000-0000-4000-8000-000000000005',
        workspaceDb,
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
      });
    } finally {
      await shutdownControlStoreWorkerClient();
      workspaceDb.sqlite.close();
    }

    await verifyAndMigrateExistingScopedDatabases(dataRoot);

    const restartedDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201');

    try {
      const row = restartedDb.sqlite
        .prepare('SELECT status, error_code FROM capability_calls WHERE call_id = ?')
        .get('cap_00000000-0000-7800-b75d-def690d8fb88') as Record<string, unknown>;

      expect(row).toEqual({
        error_code: 'capability_call_recovered_after_restart',
        status: 'unknown',
      });
    } finally {
      restartedDb.sqlite.close();
    }
  });
});

/**
 * Lists SQLite user tables in stable order.
 *
 * @param sqlite Open SQLite database.
 * @returns Table names sorted by SQLite name.
 */
function listTables(sqlite: { prepare: (sql: string) => { all: () => unknown[] } }): string[] {
  const rows = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as Array<{ name: string }>;

  return rows.map((row) => row.name);
}

/**
 * Lists one SQLite table's columns in declaration order.
 *
 * @param sqlite Open SQLite database.
 * @param tableName Exact trusted table name from the test.
 * @returns Column names in declaration order.
 */
function tableColumns(
  sqlite: { prepare: (sql: string) => { all: () => unknown[] } },
  tableName: string
): string[] {
  return sqlite
    .prepare(`PRAGMA table_info(${tableName})`)
    .all()
    .map((column) => (column as { name: string }).name);
}

/** The query-only opener passes dev:ino. An empty identity is not a file. */
function requireOwnerFileIdentity(identity: string): void {
  if (!/^\d+:\d+$/.test(identity)) throw new ServerOwnerAdmissionError('recovery-required');
}

/** Status is ready. The read case does not call the kernel methods. */
function healthyCommunicationKernel(): NonNullable<
  Parameters<typeof prepareCommunicationOwner>[0]['kernel']
> {
  const unused = async () => {
    throw new Error('This Communication case only reads the bound snapshot.');
  };
  return {
    status: () => ({ state: 'ready', owner: 'control-kernel' }),
    reserveChannelInbound: unused,
    inspectChannelInbound: unused,
    bindChannelInboundOrigin: unused,
    settleChannelInbound: unused,
    inspectPairingAudit: unused,
    relayPairingAudit: unused,
  };
}

/**
 * Lists recorded native migration ids in stable order.
 *
 * @param sqlite Open SQLite database.
 * @param scope Journal scope.
 * @returns Migration ids sorted by id.
 */
function listMigrationIds(
  sqlite: import('better-sqlite3').Database,
  scope: 'core' | 'user' | 'workspace'
): string[] {
  return listAppliedNativeMigrationIds(sqlite, scope);
}

describe('split Server owner admission through the native worker', () => {
  const work = { owner: 'server-work' } as const;
  const communication = { owner: 'communication' } as const;
  const nanoHost = { owner: 'nanohost' } as const;
  const baseline = 'CREATE TABLE owner_rows (id INTEGER PRIMARY KEY, content TEXT NOT NULL);';
  const separateBaseline =
    'CREATE TABLE owner_rows (id INTEGER PRIMARY KEY, content BLOB NOT NULL);';
  const originalCwd = process.cwd();
  let fixtureRoot: string;
  let dataRoot: string;

  /** Writes an isolated shipped-layout test journal with dates deliberately shared by other owners. */
  function writeJournal(scope: string, sql: string, nextSql?: string): void {
    const folder = join(fixtureRoot, 'drizzle', scope);
    mkdirSync(join(folder, 'meta'), { recursive: true });
    const first = { idx: 0, version: '6', tag: '0000_baseline', when: 1000, breakpoints: true };
    const next = { ...first, idx: 1, tag: '0001_pending', when: 2000 };
    writeFileSync(join(folder, '0000_baseline.sql'), sql);
    if (nextSql) writeFileSync(join(folder, '0001_pending.sql'), nextSql);
    writeFileSync(
      join(folder, 'meta', '_journal.json'),
      JSON.stringify({
        version: '7',
        dialect: 'sqlite',
        entries: nextSql ? [first, next] : [first],
      })
    );
  }

  beforeEach(() => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'openkit-server-owners-'));
    dataRoot = join(fixtureRoot, 'root');
    mkdirSync(dataRoot);
    process.chdir(fixtureRoot);
  });

  afterEach(async () => {
    try {
      await shutdownControlStoreWorkerClient();
    } finally {
      process.chdir(originalCwd);
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('computes the Core, service and flat extension paths and leaves a missing owner absent', async () => {
    const client = getControlStoreWorkerClient();
    expect(serverStoragePath(dataRoot, 'control-kernel')).toBe(
      join(dataRoot, 'server/db/core.sqlite')
    );
    expect(serverStoragePath(dataRoot, work.owner)).toBe(
      join(dataRoot, 'server/services/server-work/state.sqlite')
    );
    expect(serverStoragePath(dataRoot, nanoHost.owner)).toBe(
      join(dataRoot, 'server/extensions/nanohost/state.sqlite')
    );
    expect(serverStoragePath(dataRoot, 'discord')).toBe(
      join(dataRoot, 'server/extensions/discord/state.sqlite')
    );
    expect(serverStoragePath(dataRoot, 'openai-agents')).toBe(
      join(dataRoot, 'server/extensions/openai-agents/state.sqlite')
    );
    await expect(client.openServerOwner(dataRoot, work)).resolves.toEqual({
      state: 'unavailable',
      owner: work.owner,
      reason: 'missing',
    });
    expect(existsSync(join(dataRoot, 'server'))).toBe(false);
  });

  it('provisions one owner journal, gates legacy writes and reopens retained bytes after close', async () => {
    writeJournal('services/server-work', baseline);
    const client = getControlStoreWorkerClient();
    const path = serverStoragePath(dataRoot, work.owner);
    const ready = { state: 'ready', owner: work.owner };
    await expect(
      Promise.all([
        client.provisionServerOwner(dataRoot, work),
        client.provisionServerOwner(dataRoot, work),
      ])
    ).resolves.toEqual([ready, ready]);
    await expect(client.openServerOwner(dataRoot, work)).resolves.toEqual(ready);
    await expect(
      client.write(`server-owner:${path}`, [
        { mode: 'run', sql: "INSERT INTO owner_rows VALUES (1, 'legacy')", parameters: [] },
      ])
    ).rejects.toMatchObject({ code: 'precondition', commit: 'not-committed' });
    const evidence = await openServerOwnerReadConnection(
      dataRoot,
      work.owner,
      requireOwnerFileIdentity
    );
    const usable = () => {
      expect(evidence.open).toBe(true);
      expect(evidence.readonly).toBe(true);
      expect(evidence.pragma('query_only', { simple: true })).toBe(1);
      expect(evidence.prepare('SELECT * FROM owner_rows').all()).toEqual([]);
      expect(evidence.prepare('SELECT created_at FROM __drizzle_migrations').all()).toEqual([
        { created_at: 1000 },
      ]);
    };
    let closed: Promise<unknown> | undefined;
    try {
      usable();
      // The admitted reader stays open across the close race.
      const racing = client.readServerWorkSnapshot(dataRoot, 'server-work.thread-records', [
        dataRoot,
      ]);
      closed = client.closeServerOwner(dataRoot, work.owner);
      await expect(racing).resolves.toMatchObject({
        state: 'unavailable',
        reason: 'recovery-required',
      });
      await expect(
        client.readServerWorkSnapshot(dataRoot, 'server-work.thread-records', [dataRoot])
      ).resolves.toMatchObject({
        state: 'unavailable',
        reason: 'recovery-required',
      });
      await expect
        .poll(() => client.openServerOwner(dataRoot, work), { timeout: 3_000 })
        .toEqual({ state: 'unavailable', owner: work.owner, reason: 'recovery-required' });
      // New reads are refused while the already admitted reader remains usable.
      usable();
    } finally {
      evidence.close();
      await closed;
    }
    const bytes = readFileSync(path);
    await expect(
      client.readServerWorkSnapshot(dataRoot, 'server-work.thread-records', [dataRoot])
    ).resolves.toMatchObject({
      state: 'unavailable',
      reason: 'recovery-required',
    });
    await client.closeServerOwner(dataRoot, work.owner);
    expect(readdirSync(dirname(path))).toEqual(['state.sqlite']);
    await expect(client.openServerOwner(dataRoot, work)).resolves.toEqual(ready);
    await client.closeServerOwner(dataRoot, work.owner);
    expect(readFileSync(path)).toEqual(bytes);
    expect(readdirSync(dirname(path))).toEqual(['state.sqlite']);
  });

  it('leaves a failed migration unpublished and keeps Core and sibling owner admission available', async () => {
    const core = openCoreDbWithIntegrityCheck(dataRoot);
    try {
      applyMigrations(core);
      writeJournal(
        'services/server-work',
        `${baseline}\n--> statement-breakpoint\nINVALID OWNER SQL;`
      );
      writeJournal('services/communication', separateBaseline);
      const client = getControlStoreWorkerClient();
      await expect(client.provisionServerOwner(dataRoot, work)).resolves.toEqual({
        state: 'unavailable',
        owner: work.owner,
        reason: 'migration-failed',
      });
      const failedPath = serverStoragePath(dataRoot, work.owner);
      expect(existsSync(failedPath)).toBe(false);
      expect(readdirSync(dirname(failedPath))).toEqual([]);
      await expect(client.provisionServerOwner(dataRoot, communication)).resolves.toEqual({
        state: 'ready',
        owner: communication.owner,
      });

      const event = recordServerAuditEvent({
        coreDb: core,
        action: 'test.owner-admission',
        outcome: 'succeeded',
        summary: 'Core remains available.',
      });
      expect(listServerAuditEvents(core).map((audit) => audit.id)).toContain(event.id);
      writeJournal('services/server-work', baseline);
      await expect(client.provisionServerOwner(dataRoot, work)).resolves.toEqual({
        state: 'ready',
        owner: work.owner,
      });
    } finally {
      core.sqlite.close();
    }
  });

  it('rejects mismatched ledgers, absent schema, aliases and corruption without replacing data', async () => {
    writeJournal('services/server-work', baseline);
    writeJournal('services/communication', separateBaseline);
    const client = getControlStoreWorkerClient();
    await client.provisionServerOwner(dataRoot, work);
    await client.closeServerOwner(dataRoot, work.owner);
    const workPath = serverStoragePath(dataRoot, work.owner);
    const communicationPath = serverStoragePath(dataRoot, communication.owner);
    mkdirSync(dirname(communicationPath));
    const expected = { state: 'unavailable', owner: communication.owner, reason: 'unsupported' };
    symlinkSync(workPath, communicationPath);
    await expect(client.openServerOwner(dataRoot, communication)).resolves.toEqual(expected);
    rmSync(communicationPath);
    linkSync(workPath, communicationPath);
    await expect(client.openServerOwner(dataRoot, communication)).resolves.toEqual(expected);
    rmSync(communicationPath);
    const original = readFileSync(workPath);
    writeFileSync(communicationPath, original);
    await expect(client.provisionServerOwner(dataRoot, communication)).resolves.toEqual(expected);
    expect(readFileSync(communicationPath)).toEqual(original);

    const db = new Database(workPath, { fileMustExist: true });
    db.exec('DROP TABLE owner_rows');
    db.close();
    await expect(client.openServerOwner(dataRoot, work)).resolves.toEqual({
      ...expected,
      owner: work.owner,
    });
    writeFileSync(communicationPath, 'invalid SQLite bytes');
    await expect(client.openServerOwner(dataRoot, communication)).resolves.toEqual({
      ...expected,
      reason: 'corrupt',
    });
    expect(readFileSync(communicationPath, 'utf8')).toBe('invalid SQLite bytes');
  });

  it('refuses the shipped Communication ledger when its active-User index is missing', async () => {
    const journal = join(fixtureRoot, 'drizzle/services/communication');
    mkdirSync(join(journal, 'meta'), { recursive: true });
    for (const file of ['0000_baseline.sql', 'meta/_journal.json']) {
      const shipped = new URL(`../../drizzle/services/communication/${file}`, import.meta.url);
      writeFileSync(join(journal, file), readFileSync(shipped));
    }
    const shippedWork = readFileSync(
      new URL('../../drizzle/services/server-work/0000_baseline.sql', import.meta.url)
    );
    writeJournal(
      'services/server-work',
      `${shippedWork}\n--> statement-breakpoint\nCREATE TABLE owner_rows (id INTEGER PRIMARY KEY, content TEXT NOT NULL);\n`
    );
    const client = getControlStoreWorkerClient();
    const coreDb = openCoreDb(dataRoot);
    try {
      const userId = 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b';
      await expect(client.provisionServerOwner(dataRoot, communication)).resolves.toEqual({
        state: 'ready',
        owner: communication.owner,
      });
      const bound = await prepareCommunicationOwner({
        coreDb,
        mode: 'local',
        kernel: healthyCommunicationKernel(),
      });
      expect(bound.state).toBe('ready');
      if (bound.state !== 'ready') throw new Error('Communication binding is not ready.');
      const readBinding = () => bound.value.owners.communication.storage.readBinding(userId);
      await expect(readBinding()).resolves.toEqual({ state: 'ready', value: null });
      await client.closeServerOwner(dataRoot, communication.owner);
      await expect(client.provisionServerOwner(dataRoot, work)).resolves.toEqual({
        state: 'ready',
        owner: work.owner,
      });
      const path = serverStoragePath(dataRoot, communication.owner);
      const tampered = new Database(path, { fileMustExist: true });
      try {
        const original = tampered.prepare('SELECT hash FROM __drizzle_migrations').all();
        tampered.exec('DROP INDEX channel_bindings_active_user');
        expect(tampered.prepare('SELECT hash FROM __drizzle_migrations').all()).toEqual(original);
      } finally {
        tampered.close();
      }
      const bytes = readFileSync(path);
      await expect(client.openServerOwner(dataRoot, communication)).resolves.toEqual({
        state: 'unavailable',
        owner: communication.owner,
        reason: 'unsupported',
      });
      await expect(readBinding()).resolves.toEqual({
        state: 'unavailable',
        owner: communication.owner,
        reason: 'recovery-required',
      });
      expect(readFileSync(path)).toEqual(bytes);
      expect(readdirSync(dirname(path))).toEqual(['state.sqlite']);
      const sibling = await openServerOwnerReadConnection(
        dataRoot,
        work.owner,
        requireOwnerFileIdentity
      );
      try {
        expect(sibling.prepare('SELECT * FROM owner_rows').all()).toEqual([]);
      } finally {
        sibling.close();
      }
      await expect(
        client.readServerWorkSnapshot(dataRoot, 'server-work.intent', ['missing-intent'])
      ).resolves.toEqual({ state: 'ready', value: null });
    } finally {
      coreDb.sqlite.close();
    }
  });

  it('holds a supported existing prefix with pending DDL until a verified copy path is available', async () => {
    writeJournal('extensions/nanohost', baseline);
    const client = getControlStoreWorkerClient();
    await client.provisionServerOwner(dataRoot, nanoHost);
    await client.closeServerOwner(dataRoot, nanoHost.owner);
    writeJournal(
      'extensions/nanohost',
      baseline,
      'ALTER TABLE owner_rows ADD COLUMN revision INTEGER;'
    );
    const path = serverStoragePath(dataRoot, nanoHost.owner);
    const before = readFileSync(path);
    await expect(client.openServerOwner(dataRoot, nanoHost)).resolves.toEqual({
      state: 'unavailable',
      owner: nanoHost.owner,
      reason: 'recovery-required',
    });
    expect(readFileSync(path)).toEqual(before);
  });

  it.each([false, true])(
    'verifies committed WAL before owner DDL and retains the copy when migration fails=%s',
    async (failMigration) => {
      writeJournal('extensions/nanohost', baseline);
      const client = getControlStoreWorkerClient();
      await client.provisionServerOwner(dataRoot, nanoHost);
      await client.closeServerOwner(dataRoot, nanoHost.owner);
      const path = serverStoragePath(dataRoot, nanoHost.owner);
      const source = new Database(path, { fileMustExist: true });
      try {
        source.pragma('synchronous = FULL');
        source.pragma('wal_autocheckpoint = 0');
        source.pragma('wal_checkpoint(TRUNCATE)');
        const before = readFileSync(path);
        source.prepare('INSERT INTO owner_rows VALUES (?, ?)').run(4, 'WAL only');
        expect(readFileSync(path)).toEqual(before);
        const alter = 'ALTER TABLE owner_rows ADD COLUMN revision INTEGER;';
        writeJournal(
          'extensions/nanohost',
          baseline,
          failMigration
            ? `${alter}
--> statement-breakpoint
INVALID OWNER SQL;`
            : alter
        );
        ensureLayout(dataRoot);
        const lock = acquireDataRootLock(dataRoot, { bootId: 'owner-migration' });
        const migration = client.migrateServerOwner(dataRoot, nanoHost, lock);
        lock.release();
        let migrated: Awaited<typeof migration>;
        try {
          expect(() =>
            acquireDataRootLock(dataRoot, { bootId: 'competing-holder' }).release()
          ).toThrow(DataRootLockError);
        } finally {
          migrated = await migration;
        }
        acquireDataRootLock(dataRoot, { bootId: 'successor-holder' }).release();
        expect(migrated).toEqual(
          failMigration
            ? { state: 'unavailable', owner: nanoHost.owner, reason: 'migration-failed' }
            : { state: 'ready', owner: nanoHost.owner }
        );
        const copy = readdirSync(dirname(path)).filter((name) =>
          name.startsWith('.owner-migration-')
        );
        expect(copy).toHaveLength(1);
        const snapshot = new Database(join(dirname(path), copy[0]!, 'state.sqlite.before'), {
          readonly: true,
          fileMustExist: true,
        });
        try {
          expect(snapshot.pragma('integrity_check', { simple: true })).toBe('ok');
          expect(snapshot.prepare('SELECT * FROM owner_rows').all()).toEqual([
            { id: 4, content: 'WAL only' },
          ]);
          expect(
            snapshot.prepare('SELECT created_at FROM __drizzle_migrations').pluck().all()
          ).toEqual([1000]);
        } finally {
          snapshot.close();
        }
        expect(
          source
            .prepare('SELECT created_at FROM __drizzle_migrations ORDER BY created_at')
            .pluck()
            .all()
        ).toEqual(failMigration ? [1000] : [1000, 2000]);
        expect(source.pragma('table_info(owner_rows)')).toHaveLength(failMigration ? 2 : 3);
      } finally {
        source.close();
      }
    }
  );

  it('refuses a migration before copy or DDL when the native copy forecast cannot reserve space', async () => {
    writeJournal('extensions/nanohost', baseline);
    const client = getControlStoreWorkerClient();
    await client.provisionServerOwner(dataRoot, nanoHost);
    await client.closeServerOwner(dataRoot, nanoHost.owner);
    writeJournal(
      'extensions/nanohost',
      baseline,
      'ALTER TABLE owner_rows ADD COLUMN revision INTEGER;'
    );
    const path = serverStoragePath(dataRoot, nanoHost.owner);
    const before = readFileSync(path);
    client.setFileStorageAdmission(
      dataRoot,
      new FileStorageAdmission(
        dataRoot,
        () => 0n,
        () => BigInt(CONTROL_STORE_BUDGET.maxWalBytes) + 4_096n
      )
    );
    ensureLayout(dataRoot);
    const lock = acquireDataRootLock(dataRoot, { bootId: 'owner-migration-without-space' });
    try {
      await expect(client.migrateServerOwner(dataRoot, nanoHost, lock)).resolves.toEqual({
        state: 'unavailable',
        owner: nanoHost.owner,
        reason: 'full',
      });
    } finally {
      lock.release();
    }
    await expect(client.migrateServerOwner(dataRoot, nanoHost, lock)).resolves.toEqual({
      state: 'unavailable',
      owner: nanoHost.owner,
      reason: 'recovery-required',
    });
    expect(readFileSync(path)).toEqual(before);
    expect(
      readdirSync(dirname(path)).filter((name) => name.startsWith('.owner-migration-'))
    ).toEqual([]);
  });
});
