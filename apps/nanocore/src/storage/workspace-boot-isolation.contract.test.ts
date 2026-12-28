import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId, RETAINED_FORMAT_VERSION, readRetainedV1 } from '@openkit/protocol';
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
import { StoredWorkspaceV1Schema } from '../history/retained-work-metadata-v1.js';
import {
  ensureInitialPolicyRevisionInTx,
  readActiveCompiledPolicyInTx,
} from '../policy/policy-revision-kind.js';
import { recoverRestoringWorkspaces } from '../workspace/workspace-provisioning.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor, type StorageReadTx } from './control-store.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, ensureLayout, workspaceGenerationPath } from './fs-layout.js';
import {
  applyNativeScopeMigrations,
  IncompleteWorkspaceGenerationError,
  inspectExistingWorkspaceGeneration,
  migrateWorkspaceGenerationFile,
  type WorkspaceGenerationVerifyContext,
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
    readonly kind?: 'general' | 'personal';
    readonly recordWorkspaceId?: string;
    readonly memberUserId?: string;
  }
): void {
  createCurrentWorkspaceDb(dbPath, {
    workspaceId: options.workspaceId,
    ownerUserId: options.ownerUserId,
    seedPolicyHead: false,
    seedControlWorkspace: options.seedRows,
    kind: options.kind,
    recordWorkspaceId: options.recordWorkspaceId,
    memberUserId: options.memberUserId,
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
    readonly seedControlWorkspace?: boolean | undefined;
    readonly kind?: 'general' | 'personal' | undefined;
    readonly recordWorkspaceId?: string | undefined;
    readonly memberUserId?: string | undefined;
    readonly dropPolicyHeadsTable?: boolean | undefined;
  }
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  try {
    applyNativeScopeMigrations(sqlite, 'workspace');
    if (options.seedControlWorkspace !== false) {
      const storedWorkspaceId = options.recordWorkspaceId ?? options.workspaceId;
      const storedMemberUserId = options.memberUserId ?? options.ownerUserId;
      const recordJson = JSON.stringify({
        schemaVersion: RETAINED_FORMAT_VERSION,
        id: storedWorkspaceId,
        kind: options.kind ?? 'general',
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      });
      sqlite
        .prepare(
          `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
           VALUES (?, 1, 1, ?)`
        )
        .run(storedWorkspaceId, recordJson);
      sqlite
        .prepare(
          `INSERT INTO workspace_members (
             workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
           ) VALUES (?, ?, 'active', NULL, '2026-12-22T00:00:00.000Z', NULL, 1, '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')`
        )
        .run(storedWorkspaceId, storedMemberUserId);
    }
    if (options.seedPolicyHead) {
      controlStoreFor(sqlite).write((tx) => {
        ensureInitialPolicyRevisionInTx(tx, {
          kind: 'workspace',
          workspaceId: options.workspaceId,
        });
      });
    }
    if (options.dropPolicyHeadsTable) {
      sqlite.exec('DROP TABLE policy_heads');
    }
    sqlite.pragma('wal_checkpoint(TRUNCATE)');
    sqlite.pragma('journal_mode = DELETE');
  } finally {
    if (sqlite.open) sqlite.close();
  }
}

/** Matches storage-operations/workspace.ts seeded-row reservation verifier (ID, schema, kind, owner). */
function verifyReservedCandidateRows(
  wsReadTx: StorageReadTx,
  context: WorkspaceGenerationVerifyContext,
  expected: {
    readonly workspaceId: string;
    readonly ownerUserId: string;
    readonly reservedPersonal: boolean;
  }
): void {
  if (!context.prePolicyLedger) {
    readActiveCompiledPolicyInTx(wsReadTx, {
      kind: 'workspace',
      workspaceId: expected.workspaceId,
    });
  }
  const wsRow = wsReadTx.get<{
    readonly schemaVersion: unknown;
    readonly record_json: string;
  }>(
    'SELECT schema_version AS schemaVersion, record_json FROM control_workspaces WHERE id = ?',
    expected.workspaceId
  );
  if (!wsRow) {
    throw new IncompleteWorkspaceGenerationError(
      'Staged Workspace generation is missing control_workspaces row.'
    );
  }
  if (
    typeof wsRow.schemaVersion === 'number' &&
    Number.isInteger(wsRow.schemaVersion) &&
    wsRow.schemaVersion > RETAINED_FORMAT_VERSION
  ) {
    throw new BootConfigError(
      'migration_unsupported_workspace',
      'Staged Workspace record uses a newer schemaVersion.'
    );
  }
  let decodedJson: unknown;
  try {
    decodedJson = JSON.parse(wsRow.record_json);
  } catch (error) {
    throw new IncompleteWorkspaceGenerationError(
      'Staged Workspace control_workspaces record_json is invalid JSON.',
      { cause: error }
    );
  }
  const parsedWsResult = readRetainedV1(wsRow, () =>
    StoredWorkspaceV1Schema.safeParse(decodedJson)
  );
  if (!parsedWsResult.success || parsedWsResult.data.id !== expected.workspaceId) {
    throw new IncompleteWorkspaceGenerationError(
      'Staged Workspace control_workspaces record failed v1 validation.'
    );
  }
  if ((parsedWsResult.data.kind === 'personal') !== expected.reservedPersonal) {
    throw new IncompleteWorkspaceGenerationError(
      'Staged Workspace control_workspaces kind disagrees with reservation.'
    );
  }
  const memberRow = wsReadTx.get<{ readonly status: string }>(
    'SELECT status FROM workspace_members WHERE workspace_id = ? AND user_id = ?',
    expected.workspaceId,
    expected.ownerUserId
  );
  if (memberRow?.status !== 'active') {
    throw new IncompleteWorkspaceGenerationError(
      'Staged Workspace generation is missing active owner membership.'
    );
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
    const droppedTableActiveId = allocateEntityId('ws');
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
    const droppedTableActivePath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', droppedTableActiveId),
      droppedTableActiveId,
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
    createCurrentWorkspaceDb(droppedTableActivePath, {
      workspaceId: droppedTableActiveId,
      ownerUserId,
      seedPolicyHead: false,
      dropPolicyHeadsTable: true,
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
      workspaceId: droppedTableActiveId,
      ownerUserId,
      lifecycleState: 'active',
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
    const beforeDroppedTable = readFileSync(droppedTableActivePath);
    const beforePrePolicy = readFileSync(prePolicyActivePath);

    // Restart preparation MUST NOT abort Core startup and MUST hold only the four bad Workspaces.
    await expect(
      prepareDatabases(dataRoot, {
        freshInitialization: false,
        releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
      })
    ).resolves.toMatchObject({ migrationIds: expect.any(Array) });

    expect(isScopeAdmitted(dataRoot, 'workspace', healthyId)).toBe(true);
    expect(isScopeAdmitted(dataRoot, 'workspace', missingHeadActiveId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', missingHeadArchivedId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', droppedTableActiveId)).toBe(false);
    expect(isScopeAdmitted(dataRoot, 'workspace', prePolicyActiveId)).toBe(false);

    expect(scopeAuthorityFailure(dataRoot, 'workspace', missingHeadActiveId)).toMatchObject({
      check: 'database',
      reasonCategory: 'corrupt',
    });
    expect(scopeAuthorityFailure(dataRoot, 'workspace', missingHeadArchivedId)).toMatchObject({
      check: 'database',
      reasonCategory: 'corrupt',
    });
    // 0012_policy_revisions is recorded as applied, yet policy_heads is gone -> corrupt, NOT unsupported.
    expect(scopeAuthorityFailure(dataRoot, 'workspace', droppedTableActiveId)).toMatchObject({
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
    for (const heldId of [
      missingHeadActiveId,
      missingHeadArchivedId,
      droppedTableActiveId,
      prePolicyActiveId,
    ]) {
      expect(
        readiness.subsystems.storage.reasons.some((r) => r.blocks.includes(`workspace:${heldId}`))
      ).toBe(true);
    }

    // Zero bytes changed and zero auto-seeding on any held Workspace (including pre-0012 & archived).
    expect(readFileSync(missingHeadActivePath).equals(beforeActive)).toBe(true);
    expect(readFileSync(missingHeadArchivedPath).equals(beforeArchived)).toBe(true);
    expect(readFileSync(droppedTableActivePath).equals(beforeDroppedTable)).toBe(true);
    expect(readFileSync(prePolicyActivePath).equals(beforePrePolicy)).toBe(true);
    expect(existsSync(`${missingHeadArchivedPath}-wal`)).toBe(false);
    expect(existsSync(`${missingHeadArchivedPath}-shm`)).toBe(false);

    // Held Workspaces fail closed while the healthy sibling continues serving reads and writes.
    const probe = { action: 'probe', outcome: 'succeeded', summary: 'Probe.' } as const;
    for (const heldId of [missingHeadActiveId, droppedTableActiveId, prePolicyActiveId]) {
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

  it('distinguishes an intact pre-0012 candidate from post-0012 missing table, wrong kind/owner/ID pre-0012 candidates, and refuses wrong-Workspace returned generations (A-STO-58, NC11 #531/#532)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-cand-'));
    roots.push(dataRoot);
    const ownerUserId = allocateEntityId('usr');
    const otherUserId = allocateEntityId('usr');
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

    // 1) Intact pre-0012 creation candidate matching ID, schema, active owner, and kind -> unverifiable/unsupported, bytes unchanged.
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
      kind: 'general',
    });
    const prePolicyBefore = readFileSync(prePolicyDbPath);

    const prePolicyInspection = inspectExistingWorkspaceGeneration(
      prePolicyDbPath,
      (wsReadTx, context) => {
        expect(context.prePolicyLedger).toBe(true);
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: prePolicyWsId,
          ownerUserId,
          reservedPersonal: false,
        });
      }
    );
    expect(prePolicyInspection).toMatchObject({
      status: 'unverifiable',
      reasonCategory: 'unsupported',
    });
    expect(readFileSync(prePolicyDbPath).equals(prePolicyBefore)).toBe(true);

    // 2) Ledger with 0012_policy_revisions applied and policy_heads table dropped -> incomplete (NOT unsupported).
    const droppedTableCandidateId = allocateEntityId('ws');
    const droppedTableCandidatePath = join(dataRoot, 'dropped-policy-table-candidate.sqlite');
    createCurrentWorkspaceDb(droppedTableCandidatePath, {
      workspaceId: droppedTableCandidateId,
      ownerUserId,
      seedPolicyHead: false,
      dropPolicyHeadsTable: true,
    });
    expect(
      inspectExistingWorkspaceGeneration(droppedTableCandidatePath, (wsReadTx, context) => {
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: droppedTableCandidateId,
          ownerUserId,
          reservedPersonal: false,
        });
      })
    ).toEqual({ status: 'incomplete' });

    // 3) Genuine pre-0012 candidate with opposite kind (general in personal reservation) -> incomplete.
    const oppositeKindWsId = allocateEntityId('ws');
    const oppositeKindPath = join(dataRoot, 'pre-policy-opposite-kind.sqlite');
    createPrePolicyBaselineWorkspaceDb(oppositeKindPath, {
      workspaceId: oppositeKindWsId,
      ownerUserId,
      seedRows: true,
      kind: 'general',
    });
    expect(
      inspectExistingWorkspaceGeneration(oppositeKindPath, (wsReadTx, context) => {
        expect(context.prePolicyLedger).toBe(true);
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: oppositeKindWsId,
          ownerUserId,
          reservedPersonal: true,
        });
      })
    ).toEqual({ status: 'incomplete' });

    // 4) Genuine pre-0012 candidate with another owner (different active member) -> incomplete.
    const otherOwnerWsId = allocateEntityId('ws');
    const otherOwnerPath = join(dataRoot, 'pre-policy-other-owner.sqlite');
    createPrePolicyBaselineWorkspaceDb(otherOwnerPath, {
      workspaceId: otherOwnerWsId,
      ownerUserId,
      memberUserId: otherUserId,
      seedRows: true,
      kind: 'general',
    });
    expect(
      inspectExistingWorkspaceGeneration(otherOwnerPath, (wsReadTx, context) => {
        expect(context.prePolicyLedger).toBe(true);
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: otherOwnerWsId,
          ownerUserId,
          reservedPersonal: false,
        });
      })
    ).toEqual({ status: 'incomplete' });

    // 5) Genuine pre-0012 candidate holding a different Workspace ID -> incomplete.
    const wrongIdExpected = allocateEntityId('ws');
    const wrongIdStored = allocateEntityId('ws');
    const wrongIdPath = join(dataRoot, 'pre-policy-wrong-id.sqlite');
    createPrePolicyBaselineWorkspaceDb(wrongIdPath, {
      workspaceId: wrongIdExpected,
      recordWorkspaceId: wrongIdStored,
      ownerUserId,
      seedRows: true,
      kind: 'general',
    });
    expect(
      inspectExistingWorkspaceGeneration(wrongIdPath, (wsReadTx, context) => {
        expect(context.prePolicyLedger).toBe(true);
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: wrongIdExpected,
          ownerUserId,
          reservedPersonal: false,
        });
      })
    ).toEqual({ status: 'incomplete' });

    // 6) Proven incomplete pre-0012 candidate (no control_workspaces / workspace_members rows) -> incomplete.
    const emptyPrePolicyWsId = allocateEntityId('ws');
    const emptyPrePolicyPath = join(dataRoot, 'empty-pre-policy.sqlite');
    createPrePolicyBaselineWorkspaceDb(emptyPrePolicyPath, {
      workspaceId: emptyPrePolicyWsId,
      ownerUserId,
      seedRows: false,
    });
    expect(
      inspectExistingWorkspaceGeneration(emptyPrePolicyPath, (wsReadTx, context) => {
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: emptyPrePolicyWsId,
          ownerUserId,
          reservedPersonal: false,
        });
      })
    ).toEqual({ status: 'incomplete' });

    // 7) Proven incomplete current-schema candidate (valid Policy head, missing control_workspaces) -> incomplete.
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
      inspectExistingWorkspaceGeneration(incompleteCurrentPath, (wsReadTx, context) => {
        expect(context.prePolicyLedger).toBe(false);
        verifyReservedCandidateRows(wsReadTx, context, {
          workspaceId: incompleteCurrentWsId,
          ownerUserId,
          reservedPersonal: false,
        });
      })
    ).toEqual({ status: 'incomplete' });

    // 8) Returned / activated generation guard (`migrateWorkspaceGenerationFile`, NC11 #531):
    //    requires caller-supplied workspaceId, refuses pre-0012, post-0012 missing table/head, and
    //    another Workspace's valid DB before writable open with bytes unchanged.
    expect(() =>
      migrateWorkspaceGenerationFile(prePolicyDbPath, { workspaceId: prePolicyWsId })
    ).toThrow(BootConfigError);
    expect(readFileSync(prePolicyDbPath).equals(prePolicyBefore)).toBe(true);

    const droppedBefore = readFileSync(droppedTableCandidatePath);
    expect(() =>
      migrateWorkspaceGenerationFile(droppedTableCandidatePath, {
        workspaceId: droppedTableCandidateId,
        requireCleanAtRest: true,
      })
    ).toThrow(BootConfigError);
    expect(readFileSync(droppedTableCandidatePath).equals(droppedBefore)).toBe(true);

    const missingHeadReturnedId = allocateEntityId('ws');
    const missingHeadReturnedPath = join(dataRoot, 'returned-no-policy.sqlite');
    createCurrentWorkspaceDb(missingHeadReturnedPath, {
      workspaceId: missingHeadReturnedId,
      ownerUserId,
      seedPolicyHead: false,
    });
    const returnedBefore = readFileSync(missingHeadReturnedPath);
    expect(() =>
      migrateWorkspaceGenerationFile(missingHeadReturnedPath, {
        workspaceId: missingHeadReturnedId,
        requireCleanAtRest: true,
      })
    ).toThrow(BootConfigError);
    expect(readFileSync(missingHeadReturnedPath).equals(returnedBefore)).toBe(true);

    // Another Workspace's valid generation (even with its own Policy head and pending migrations
    // after 0012) MUST be refused before writable open when expected workspaceId differs.
    const healthyId = allocateEntityId('ws');
    const otherWorkspaceId = allocateEntityId('ws');
    const otherWorkspacePath = join(dataRoot, 'returned-other-workspace.sqlite');
    createCurrentWorkspaceDb(otherWorkspacePath, {
      workspaceId: otherWorkspaceId,
      ownerUserId,
      seedPolicyHead: true,
    });
    rewindSqliteDatabaseToMigration(otherWorkspacePath, {
      scope: 'workspace',
      throughTag: '0012_policy_revisions',
    });
    const otherWorkspaceBefore = readFileSync(otherWorkspacePath);
    expect(() =>
      migrateWorkspaceGenerationFile(otherWorkspacePath, {
        workspaceId: healthyId,
        requireCleanAtRest: true,
      })
    ).toThrow(BootConfigError);
    expect(readFileSync(otherWorkspacePath).equals(otherWorkspaceBefore)).toBe(true);

    // Matching expected workspaceId succeeds (including applying pending post-0012 migrations).
    expect(() =>
      migrateWorkspaceGenerationFile(otherWorkspacePath, {
        workspaceId: otherWorkspaceId,
        requireCleanAtRest: true,
      })
    ).not.toThrow();
  });

  it('keeps an intact pre-0012 pending creation candidate untouched through recoverRestoringWorkspaces while healthy siblings stay admitted (A-STO-58)', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-boot-recover-cand-'));
    roots.push(dataRoot);
    const ownerUserId = allocateEntityId('usr');
    await prepareDatabases(dataRoot, {
      freshInitialization: true,
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    });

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
      kind: 'general',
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
  });
});
