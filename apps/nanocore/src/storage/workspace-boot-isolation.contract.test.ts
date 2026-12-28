import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { listWorkspaceAuditEvents, recordWorkspaceAuditEvent } from '../audit-events.js';
import {
  computeBootReadinessSnapshot,
  createBootId,
  isScopeAdmitted,
  scopeAuthorityFailure,
  withScopeAdmissionReadiness,
} from '../bootstrap/readiness.js';
import { BootConfigError } from '../config/mode.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import { recoverRestoringWorkspaces } from '../workspace/workspace-provisioning.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, ensureLayout, workspaceGenerationPath } from './fs-layout.js';
import {
  applyNativeScopeMigrations,
  IncompleteWorkspaceGenerationError,
  inspectExistingWorkspaceGeneration,
  migrateWorkspaceGenerationFile,
} from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { rewindSqliteDatabaseToMigration } from './test-support/drizzle-rewind.js';

const roots: string[] = [];

afterEach(async () => {
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createPrePolicyBaselineWorkspaceDb(
  dbPath: string,
  options: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly seedRows: boolean;
  }
): void {
  createCurrentWorkspaceDb(dbPath, {
    workspaceId: options.workspaceId,
    ownerUserId: options.ownerUserId,
    seedPolicyHead: false,
    seedControlWorkspace: options.seedRows,
  });
  rewindSqliteDatabaseToMigration(dbPath, {
    scope: 'workspace',
    throughTag: '0000_baseline',
    droppedColumnDefaults: { backend_kind: 'encrypted-file' },
  });
}

function createCurrentWorkspaceDb(
  dbPath: string,
  options: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly seedPolicyHead: boolean;
    readonly seedControlWorkspace?: boolean;
  }
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  try {
    applyNativeScopeMigrations(sqlite, 'workspace');
    if (options.seedControlWorkspace !== false) {
      sqlite
        .prepare(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
           VALUES (?, 1, 1, '{"kind":"general"}')`
        )
        .run(options.workspaceId);
      sqlite
        .prepare(
          `INSERT INTO workspace_members (
             workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', NULL, '2026-12-22T00:00:00.000Z', NULL, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
        )
        .run(options.workspaceId, options.ownerUserId);
    }
    if (options.seedPolicyHead) {
      controlStoreFor(sqlite).write((tx) => {
        ensureInitialPolicyRevisionInTx(tx, {
          kind: 'workspace',
          workspaceId: options.workspaceId,
        });
      });
    }
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
    sqlite.pragma('journal_mode = DELETE');
  } finally {
    if (sqlite.open) sqlite.close();
  }
}

function registerWorkspaceInCore(
  dataRoot: string,
  input: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly lifecycleState: 'active' | 'archived' | 'restoring';
    readonly activeDbGeneration: number | null;
  }
): void {
  const core = new Database(coreDbPath(dataRoot));
  try {
    core.pragma('foreign_keys = OFF');
    core
      .prepare(
        `INSERT INTO workspace_registry
           (workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, revision, created_at, updated_at)
         VALUES (?, ?, 'active', ?, ?, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
      )
      .run(input.workspaceId, input.ownerUserId, input.lifecycleState, input.activeDbGeneration);
  } finally {
    core.close();
  }
}

describe('Workspace startup isolation and A-STO-58 pre-Policy candidate preservation', () => {
  it('isolates missing Workspace Policy heads across active, clean-at-rest archived, and pre-0012 Workspaces without mutating bytes while healthy siblings run (A-FLT-65, A-FLT-68)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-iso-'));
    roots.push(dataRoot);
    const ownerUserId = allocateEntityId('usr');

    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    const healthyId = allocateEntityId('ws');
    const missingHeadActiveId = allocateEntityId('ws');
    const missingHeadArchivedId = allocateEntityId('ws');
    const prePolicyActiveId = allocateEntityId('ws');

    const healthyPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', healthyId),
      healthyId,
      1
    );
    const missingHeadActivePath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', missingHeadActiveId),
      missingHeadActiveId,
      1
    );
    const missingHeadArchivedPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', missingHeadArchivedId),
      missingHeadArchivedId,
      1
    );
    const prePolicyActivePath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', prePolicyActiveId),
      prePolicyActiveId,
      1
    );

    createCurrentWorkspaceDb(healthyPath, {
      workspaceId: healthyId,
      ownerUserId,
      seedPolicyHead: true,
    });
    createCurrentWorkspaceDb(missingHeadActivePath, {
      workspaceId: missingHeadActiveId,
      ownerUserId,
      seedPolicyHead: false,
    });
    createCurrentWorkspaceDb(missingHeadArchivedPath, {
      workspaceId: missingHeadArchivedId,
      ownerUserId,
      seedPolicyHead: false,
    });
    createPrePolicyBaselineWorkspaceDb(prePolicyActivePath, {
      workspaceId: prePolicyActiveId,
      ownerUserId,
      seedRows: true,
    });

    registerWorkspaceInCore(dataRoot, {
      workspaceId: healthyId,
      ownerUserId,
      lifecycleState: 'active',
      activeDbGeneration: 1,
    });
    registerWorkspaceInCore(dataRoot, {
      workspaceId: missingHeadActiveId,
      ownerUserId,
      lifecycleState: 'active',
      activeDbGeneration: 1,
    });
    registerWorkspaceInCore(dataRoot, {
      workspaceId: missingHeadArchivedId,
      ownerUserId,
      lifecycleState: 'archived',
      activeDbGeneration: 1,
    });
    registerWorkspaceInCore(dataRoot, {
      workspaceId: prePolicyActiveId,
      ownerUserId,
      lifecycleState: 'active',
      activeDbGeneration: 1,
    });

    // Ensure clean-at-rest precondition for the archived Workspace (hits the fast-return branch).
    expect(existsSync(`${missingHeadArchivedPath}-wal`)).toBe(false);
    expect(existsSync(`${missingHeadArchivedPath}-shm`)).toBe(false);

    const beforeActive = readFileSync(missingHeadActivePath);
    const beforeArchived = readFileSync(missingHeadArchivedPath);
    const beforePrePolicy = readFileSync(prePolicyActivePath);

    // Restart preparation MUST NOT abort Core startup and MUST hold only the three bad Workspaces.
    await expect(
      prepareDatabases(dataRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      })
    ).resolves.toMatchObject({ migrationIds: expect.any(Array) });

    expect(isScopeAdmitted(dataRoot, 'workspace', healthyId)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'workspace', missingHeadActiveId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', missingHeadArchivedId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', prePolicyActiveId)).toBe(false);

    expect(scopeAuthorityFailure(dataRoot, 'workspace', missingHeadActiveId)).toMatchObject({
      check: 'database',
      reasonCategory: 'corrupt',
    });
    expect(scopeAuthorityFailure(dataRoot, 'workspace', missingHeadArchivedId)).toMatchObject({
      check: 'database',
      reasonCategory: 'corrupt',
    });
    expect(scopeAuthorityFailure(dataRoot, 'workspace', prePolicyActiveId)).toMatchObject({
      check: 'database',
      reasonCategory: 'unsupported',
    });

    const readiness = withScopeAdmissionReadiness(
      computeBootReadinessSnapshot({ bootId: createBootId() }),
      dataRoot
    );
    expect(readiness.acceptingProductWork).toBe(true);
    expect(readiness.overall).toBe('degraded');
    expect(readiness.subsystems.storage.state).toBe('degraded');
    for (const heldId of [missingHeadActiveId, missingHeadArchivedId, prePolicyActiveId]) {
      expect(
        readiness.subsystems.storage.reasons.some((r) => r.blocks.includes(`workspace:${heldId}`))
      ).toBe(true);
    }

    // Zero bytes changed and zero auto-seeding on any held Workspace (including pre-0012 & archived).
    expect(readFileSync(missingHeadActivePath).equals(beforeActive)).toBe(true);
    expect(readFileSync(missingHeadArchivedPath).equals(beforeArchived)).toBe(true);
    expect(readFileSync(prePolicyActivePath).equals(beforePrePolicy)).toBe(true);
    expect(existsSync(`${missingHeadArchivedPath}-wal`)).toBe(false);
    expect(existsSync(`${missingHeadArchivedPath}-shm`)).toBe(false);

    // Held Workspaces fail closed while the healthy sibling continues serving reads and writes.
    const probe = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;
    for (const heldId of [missingHeadActiveId, prePolicyActiveId]) {
      await expect(
        recordWorkspaceAuditEvent(dataRoot, { ...probe, workspaceId: heldId })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      await expect(listWorkspaceAuditEvents(dataRoot, heldId, CORE_CALLER)).rejects.toMatchObject({
        code: 'recovery_required',
        status: 409,
      });
    }
    // Archived held Workspace refuses even read-only access with recovery_required.
    await expect(
      listWorkspaceAuditEvents(dataRoot, missingHeadArchivedId, CORE_CALLER)
    ).rejects.toMatchObject({
      code: 'recovery_required',
      status: 409,
    });
    await recordWorkspaceAuditEvent(dataRoot, { ...probe, workspaceId: healthyId });
    const healthyEvents = await listWorkspaceAuditEvents(dataRoot, healthyId, CORE_CALLER);
    expect(healthyEvents.filter((event) => event.action === 'probe')).toHaveLength(1);
  });

  it('continues refusing whole-server startup when the Server Policy head is missing (A-FLT-66)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-srv-pol-'));
    roots.push(dataRoot);
    ensureLayout(dataRoot, {
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      seedLegacyConfigTemplates: false,
    });
    // Create a migrated Core database with intact triggers and zero Server Policy head
    // (simulating an unconverted root that bypassed stopped Policy conversion).
    const core = new Database(coreDbPath(dataRoot));
    try {
      applyNativeScopeMigrations(core, 'core');
      controlStoreFor(core).closeClean({ requireCleanAtRest: true });
    } finally {
      if (core.open) core.close();
    }

    await expect(
      prepareDatabases(dataRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      })
    ).rejects.toMatchObject({
      name: 'BootConfigError',
      code: 'policy_upgrade_required',
    });

    // No automatic Policy seeding occurred on the existing root.
    const coreCheck = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const count = (
        coreCheck
          .prepare(`SELECT COUNT(*) AS count FROM policy_heads WHERE scope_kind = 'server'`)
          .get() as { readonly count: number }
      ).count;
      expect(count).toBe(0);
    } finally {
      coreCheck.close();
    }
  });

  it('distinguishes an intact pre-0012 pending creation candidate (kept unverifiable/unsupported) from proven incomplete candidates and refuses Policy-less returned generations (A-STO-58, NC11 #531/#532)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-cand-'));
    roots.push(dataRoot);
    const ownerUserId = allocateEntityId('usr');
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    // 1) Intact pre-0012 creation candidate: classified unverifiable/unsupported (NEVER incomplete).
    const prePolicyWsId = allocateEntityId('ws');
    const prePolicyDbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', prePolicyWsId),
      prePolicyWsId,
      1
    );
    createPrePolicyBaselineWorkspaceDb(prePolicyDbPath, {
      workspaceId: prePolicyWsId,
      ownerUserId,
      seedRows: true,
    });
    const prePolicyConfigPath = join(
      dataRoot,
      'workspaces',
      prePolicyWsId,
      'config',
      'workspace.jsonc'
    );
    mkdirSync(dirname(prePolicyConfigPath), { recursive: true });
    writeFileSync(
      prePolicyConfigPath,
      JSON.stringify({ schemaVersion: 1, workspace: { name: 'Pending Pre-Policy' } }),
      'utf8'
    );
    const prePolicyBefore = readFileSync(prePolicyDbPath);

    const prePolicyInspection = inspectExistingWorkspaceGeneration(prePolicyDbPath, (wsReadTx) => {
      readActiveCompiledPolicyInTx(wsReadTx, { kind: 'workspace', workspaceId: prePolicyWsId });
    });
    expect(prePolicyInspection).toMatchObject({
      status: 'unverifiable',
      reasonCategory: 'unsupported',
    });
    expect(readFileSync(prePolicyDbPath).equals(prePolicyBefore)).toBe(true);

    // 2) Proven incomplete pre-0012 candidate (no control_workspaces / workspace_members rows) -> incomplete.
    const emptyPrePolicyPath = join(dataRoot, 'empty-pre-policy.sqlite');
    createPrePolicyBaselineWorkspaceDb(emptyPrePolicyPath, {
      workspaceId: allocateEntityId('ws'),
      ownerUserId,
      seedRows: false,
    });
    expect(
      inspectExistingWorkspaceGeneration(emptyPrePolicyPath, () => {
        throw new Error('should not reach verifyExisting');
      })
    ).toEqual({ status: 'incomplete' });

    // 3) Proven incomplete current-schema candidate (valid Policy head, missing control_workspaces) -> incomplete.
    const incompleteCurrentWsId = allocateEntityId('ws');
    const incompleteCurrentPath = join(dataRoot, 'incomplete-current.sqlite');
    createCurrentWorkspaceDb(incompleteCurrentPath, {
      workspaceId: incompleteCurrentWsId,
      ownerUserId,
      seedPolicyHead: true,
    });
    const stripControlRow = new Database(incompleteCurrentPath);
    try {
      stripControlRow
        .prepare('DELETE FROM control_workspaces WHERE id = ?')
        .run(incompleteCurrentWsId);
      stripControlRow.pragma('journal_mode = DELETE');
    } finally {
      stripControlRow.close();
    }
    expect(
      inspectExistingWorkspaceGeneration(incompleteCurrentPath, (wsReadTx) => {
        readActiveCompiledPolicyInTx(wsReadTx, {
          kind: 'workspace',
          workspaceId: incompleteCurrentWsId,
        });
        const row = wsReadTx.get(
          'SELECT id FROM control_workspaces WHERE id = ?',
          incompleteCurrentWsId
        );
        if (!row) {
          throw new IncompleteWorkspaceGenerationError('Missing control_workspaces row.');
        }
      })
    ).toEqual({ status: 'incomplete' });

    // 4) Real recoverRestoringWorkspaces keeps the intact pre-0012 pending-create candidate intact
    //    instead of committing W3 and deleting its database, while healthy siblings remain usable.
    const healthyId = allocateEntityId('ws');
    createCurrentWorkspaceDb(
      workspaceGenerationPath(join(dataRoot, 'workspaces', healthyId), healthyId, 1),
      { workspaceId: healthyId, ownerUserId, seedPolicyHead: true }
    );
    registerWorkspaceInCore(dataRoot, {
      workspaceId: healthyId,
      ownerUserId,
      lifecycleState: 'active',
      activeDbGeneration: 1,
    });
    registerWorkspaceInCore(dataRoot, {
      workspaceId: prePolicyWsId,
      ownerUserId,
      lifecycleState: 'restoring',
      activeDbGeneration: null,
    });

    await recoverRestoringWorkspaces(dataRoot);
    expect(existsSync(prePolicyDbPath)).toBe(true);
    expect(readFileSync(prePolicyDbPath).equals(prePolicyBefore)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'workspace', prePolicyWsId)).toBe(false);
    expect(scopeAuthorityFailure(dataRoot, 'workspace', prePolicyWsId)).toMatchObject({
      check: 'recovery',
      reasonCategory: 'unsupported',
      detail: 'unpublished-candidate-kept',
    });
    expect(isScopeAdmitted(dataRoot, 'workspace', healthyId)).toBe(true);

    // 5) Returned / activated generation guard (`migrateWorkspaceGenerationFile`, NC11 #531):
    //    refuses pre-0012 and missing-head Workspace DBs read-only without mutating bytes, while
    //    succeeding on a Workspace DB with a valid Policy head.
    expect(() => migrateWorkspaceGenerationFile(prePolicyDbPath)).toThrow(BootConfigError);
    expect(readFileSync(prePolicyDbPath).equals(prePolicyBefore)).toBe(true);

    const missingHeadReturnedId = allocateEntityId('ws');
    const missingHeadReturnedPath = join(dataRoot, 'returned-no-policy.sqlite');
    createCurrentWorkspaceDb(missingHeadReturnedPath, {
      workspaceId: missingHeadReturnedId,
      ownerUserId,
      seedPolicyHead: false,
    });
    const returnedBefore = readFileSync(missingHeadReturnedPath);
    expect(() =>
      migrateWorkspaceGenerationFile(missingHeadReturnedPath, { requireCleanAtRest: true })
    ).toThrow(BootConfigError);
    expect(readFileSync(missingHeadReturnedPath).equals(returnedBefore)).toBe(true);

    const validReturnedPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', healthyId),
      healthyId,
      1
    );
    expect(() =>
      migrateWorkspaceGenerationFile(validReturnedPath, { requireCleanAtRest: true })
    ).not.toThrow();
  });
});
