import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mutateNanoHostRuntimeTargetOffMain } from '../hosts/nanohost-lifecycle.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { mutateWorkerStorageBindingOffMain } from '../runtime/worker-storage-binding-storage-ops.js';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { getCoreStorageClient, shutdownAllCoreStorageClients } from './core-write-entry.js';
import { fileWorkerStageWorkspaceRestoreTree } from './file-worker-client.js';
import {
  coreDbPath,
  workspaceGenerationPath,
  workspaceRestorePredecessorDir,
} from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import { coreTarget } from './workspace-target.js';

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop()!;
    rmSync(path, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await disposeCores();
});

const WORKSPACE_DRIZZLE_DIR = fileURLToPath(new URL('../../drizzle/workspace/', import.meta.url));
const WORKSPACE_JOURNAL = JSON.parse(
  readFileSync(join(WORKSPACE_DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
) as {
  readonly entries: ReadonlyArray<{
    readonly idx: number;
    readonly when: number;
    readonly tag: string;
  }>;
};

const WORKSPACE_0001_TRIGGERS = [
  'control_workspaces_single_owner_insert',
  'control_workspaces_owner_id_immutable',
  'permission_decisions_workspace_owner_insert',
  'permission_decisions_workspace_owner_update',
  'vault_use_records_workspace_owner_insert',
  'vault_use_records_workspace_owner_update',
  'audit_events_workspace_owner_insert',
  'audit_events_workspace_owner_update',
] as const;

const WORKSPACE_0001_DROPPED_TABLES = [
  'workspace_capture_records',
  'resolved_agent_setups',
  'backend_workspace_handles',
] as const;

const WORKSPACE_BASELINE_SQL = readFileSync(
  join(WORKSPACE_DRIZZLE_DIR, '0000_baseline.sql'),
  'utf8'
);
const WORKSPACE_BASELINE_STATEMENTS = WORKSPACE_BASELINE_SQL.split('--> statement-breakpoint')
  .map((statement) => statement.trim())
  .filter(Boolean);

function baselineCreateTableSql(tableName: string): string {
  const found = WORKSPACE_BASELINE_STATEMENTS.find((statement) =>
    new RegExp(`CREATE\\s+TABLE\\s+[\\\`"]?${tableName}[\\\`"]?\\s*\\(`, 'i').test(statement)
  );
  if (!found) {
    throw new Error(`Could not find baseline CREATE TABLE statement for ${tableName}.`);
  }
  return found;
}

function baselineTableFollowups(tableName: string): string[] {
  return WORKSPACE_BASELINE_STATEMENTS.filter((statement) =>
    new RegExp(
      `CREATE\\s+(?:(?:UNIQUE\\s+)?INDEX|TRIGGER)\\s+[^;]*?\\bON\\s+[\\\`"]?${tableName}[\\\`"]?\\b`,
      'i'
    ).test(statement)
  );
}

const WORKSPACE_MIGRATED_TABLES = [
  'vault_references',
  'vault_grants',
  'vault_use_records',
  'workspace_members',
] as const;

function rewindTableToBaseline(db: Database.Database, tableName: string): void {
  const backupName = `__rewind_${tableName}`;
  const oldColumns = (
    db.prepare(`PRAGMA table_info(\`${tableName}\`)`).all() as Array<{ readonly name: string }>
  ).map((column) => column.name);
  db.exec(`ALTER TABLE \`${tableName}\` RENAME TO \`${backupName}\``);
  db.exec(baselineCreateTableSql(tableName));
  const newColumns = (
    db.prepare(`PRAGMA table_info(\`${tableName}\`)`).all() as Array<{ readonly name: string }>
  ).map((column) => column.name);
  const oldSet = new Set(oldColumns);
  const copyColumns = newColumns.filter(
    (column) => oldSet.has(column) || column === 'backend_kind'
  );
  const selectList = copyColumns
    .map((column) => (oldSet.has(column) ? `\`${column}\`` : `'encrypted-file'`))
    .join(', ');
  const targetList = copyColumns.map((column) => `\`${column}\``).join(', ');
  db.exec(
    `INSERT INTO \`${tableName}\` (${targetList}) SELECT ${selectList} FROM \`${backupName}\``
  );
  db.exec(`DROP TABLE \`${backupName}\``);
  for (const followup of baselineTableFollowups(tableName)) {
    db.exec(followup);
  }
}

/**
 * Rewinds one stopped Workspace database from the current journal back to `0000_baseline`
 * while preserving all live rows, and checkpoints cleanly into the main SQLite file.
 */
function rewindWorkspaceDbToBaseline(dbPath: string): void {
  const baselineWhen = WORKSPACE_JOURNAL.entries[0]!.when;
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    db.pragma('foreign_keys = OFF');
    db.exec('BEGIN');
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      db.exec(`DROP TRIGGER IF EXISTS \`${trigger}\``);
    }
    for (const table of WORKSPACE_0001_DROPPED_TABLES) {
      db.exec(baselineCreateTableSql(table));
    }
    db.exec('DROP TABLE IF EXISTS `vault_material`');
    db.exec('DROP INDEX IF EXISTS `vault_use_records_open_stop_wish_idx`');
    for (const table of WORKSPACE_MIGRATED_TABLES) {
      rewindTableToBaseline(db, table);
    }
    db.prepare('DELETE FROM __drizzle_migrations WHERE created_at > ?').run(baselineWhen);
    db.exec('COMMIT');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

function readWorkspaceMigrationState(dbPath: string): {
  readonly migrationCount: number;
  readonly triggerNames: string[];
  readonly droppedTablesPresent: string[];
  readonly hasStopRequestedAt: boolean;
  readonly hasVaultMaterial: boolean;
  readonly hasMembershipId: boolean;
} {
  const db = new Database(dbPath, { fileMustExist: true, readonly: true });
  try {
    const migrationCount = (
      db.prepare('SELECT COUNT(*) AS count FROM __drizzle_migrations').get() as { count: number }
    ).count;
    const triggerNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .pluck()
      .all() as string[];
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]
    );
    const droppedTablesPresent = WORKSPACE_0001_DROPPED_TABLES.filter((name) => tables.has(name));
    const useColumns = db.prepare('PRAGMA table_info(`vault_use_records`)').all() as Array<{
      readonly name: string;
    }>;
    const hasStopRequestedAt = useColumns.some((column) => column.name === 'stop_requested_at');
    const hasVaultMaterial = tables.has('vault_material');
    const memberColumns = db.prepare('PRAGMA table_info(`workspace_members`)').all() as Array<{
      readonly name: string;
    }>;
    const hasMembershipId = memberColumns.some((column) => column.name === 'membership_id');
    return {
      migrationCount,
      triggerNames,
      droppedTablesPresent,
      hasStopRequestedAt,
      hasVaultMaterial,
      hasMembershipId,
    };
  } finally {
    db.close();
  }
}

async function retryCall(core: Core, ...args: Parameters<Core['call']>) {
  const until = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(...args);
    if (
      !['capacity-exceeded', 'workspace_frozen'].includes(reply.body?.code) ||
      Date.now() >= until
    ) {
      return reply;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function seedLostSandboxBlocker(
  dataRoot: string,
  workspaceId: string,
  userId: string
): Promise<void> {
  const HOST = 'nh_boot_archiving_blocker';
  const physicalEpoch = allocateEntityId('hepoch');
  const sandbox = allocateEntityId('sbxi');
  const target = { targetId: HOST, identityId: HOST, deploymentId: 'dep' };
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'allocate',
    ...target,
    observedAt: '2026-12-22T01:00:00.000Z',
  });
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'ready',
    ...target,
    connectionGeneration: 1,
    predecessorFenced: true,
    ready: true,
    freshEmpty: true,
    physicalEpoch,
    receiptStoreId: 'a'.repeat(64),
    hostSequence: 1,
    observedAt: '2026-12-22T01:00:05.000Z',
  });
  const work = {
    workspaceId,
    threadId: allocateEntityId('th'),
    responsibleUserId: userId,
    purpose: 'work' as const,
    layout: {
      family: 'openkit-base',
      version: '1',
      uid: 1000,
      gid: 1000,
      workingDirectory: '/workspace',
      platform: { architecture: 'x86_64', os: 'linux' },
      targets: [{ target: '/workspace' }],
    } satisfies WorkerStorageLayout,
  };
  const now = '2026-12-22T01:01:00.000Z';
  const { contributorRef } = prepareWorkerStorageContributor(
    { storageRef: 'vol_boot_archiving', workspaceId: work.workspaceId, contributors: [] },
    work,
    now,
    1
  );
  await mutateWorkerStorageBindingOffMain(dataRoot, {
    kind: 'create-and-reserve',
    ...work,
    storageRef: 'vol_boot_archiving',
    expectedRevision: 1,
    deploymentId: 'dep',
    runtimeTargetId: HOST,
    launchId: 'launch_boot_archiving',
    sandboxBindingRef: 'bind_boot_archiving',
    authorizedContributorRefs: [contributorRef],
    sandboxAllocation: {
      sandboxRuntimeId: sandbox,
      sandboxBindingRef: 'bind_boot_archiving',
      sandboxIntegrationBindingRef: 'int_boot_archiving',
      sandboxCompatibilityKey: 'compat_boot_archiving',
      originPhysicalEpoch: physicalEpoch,
      imageDigest: `sha256:${'b'.repeat(64)}`,
      createRequestId: 'req_boot_archiving',
      allocDeadlineAt: '2026-12-22T01:10:00.000Z',
      maxActiveTurns: 1,
    },
    now,
  });
  await mutateNanoHostRuntimeTargetOffMain(dataRoot, {
    kind: 'lease-expired',
    targetId: HOST,
    expectedPhysicalEpoch: physicalEpoch,
    observedAt: '2026-12-22T01:05:00.000Z',
  });
  await shutdownAllCoreStorageClients();
}

describe('Core startup migrates archiving and archived Workspace databases (sprint-data)', () => {
  it('migrates an archived Workspace at start, leaves its database complete in the main file, and supports read, unarchive, and write', async () => {
    const { owner, dataRoot } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const createReqId = randomUUID();
    const workspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Archived Upgrade Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    ).id as string;

    const threadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'Before Archive Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    ok(await retryCall(core, 'workspace.archive', { workspaceId }, owner.session));
    await core.stop();

    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    rewindWorkspaceDbToBaseline(dbPath);
    const beforeUpgrade = readWorkspaceMigrationState(dbPath);
    expect(beforeUpgrade.migrationCount).toBe(1);
    expect(beforeUpgrade.triggerNames).not.toContain('control_workspaces_single_owner_insert');
    expect(beforeUpgrade.droppedTablesPresent).toEqual([...WORKSPACE_0001_DROPPED_TABLES]);
    expect(beforeUpgrade.hasVaultMaterial).toBe(false);
    expect(beforeUpgrade.hasMembershipId).toBe(false);

    // Restart Core: boot preparation must migrate the archived Workspace and leave it clean at rest.
    core = await startCore({ dataRoot, mode: 'server', identified: true });

    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    // Copy ONLY the main .sqlite file (no sidecars) to prove the migrated archived DB is complete in its main file.
    const isolatedDir = mkdtempSync(join(tmpdir(), 'openkit-archived-mainfile-'));
    cleanupPaths.push(isolatedDir);
    const isolatedCopy = join(isolatedDir, 'archived.sqlite');
    copyFileSync(dbPath, isolatedCopy);
    const afterUpgrade = readWorkspaceMigrationState(isolatedCopy);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);
    expect(afterUpgrade.hasVaultMaterial).toBe(true);
    expect(afterUpgrade.hasMembershipId).toBe(true);

    // Read while still archived.
    const listedWhileArchived = ok(
      await retryCall(core, 'thread.list', { workspaceId }, owner.session)
    );
    expect(
      (listedWhileArchived.items as Array<{ id: string }>).some((item) => item.id === threadId)
    ).toBe(true);

    // Unarchive back to active, then write.
    ok(await retryCall(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const afterUnarchiveThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After Unarchive Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(afterUnarchiveThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('migrates an archiving Workspace at start and supports read, unarchive, and write', async () => {
    const { owner, dataRoot } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const createReqId = randomUUID();
    const workspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Archiving Upgrade Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    ).id as string;

    const threadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'Before Archiving Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    await core.stop();
    // Seed a lost Sandbox blocker so workspace.archive genuinely transitions to 'archiving' and stays blocked until W9 unarchive.
    await seedLostSandboxBlocker(dataRoot, workspaceId, owner.userId);
    core = await startCore({ dataRoot, mode: 'server', identified: true });
    const blockedArchive = await retryCall(
      core,
      'workspace.archive',
      { workspaceId },
      owner.session
    );
    expect(blockedArchive.status, blockedArchive.raw).toBe(409);
    expect(blockedArchive.body?.code, blockedArchive.raw).toBe('workspace_lifecycle_conflict');
    await core.stop();

    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    rewindWorkspaceDbToBaseline(dbPath);
    expect(readWorkspaceMigrationState(dbPath).migrationCount).toBe(1);

    core = await startCore({ dataRoot, mode: 'server', identified: true });

    const afterUpgrade = readWorkspaceMigrationState(dbPath);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);

    const listedWhileArchiving = ok(
      await retryCall(core, 'thread.list', { workspaceId }, owner.session)
    );
    expect(
      (listedWhileArchiving.items as Array<{ id: string }>).some((item) => item.id === threadId)
    ).toBe(true);

    // W9: unarchive from Archiving back to Active, then write.
    ok(await retryCall(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const newThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After Archiving Reopen', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(newThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('keeps Core booting when an archived Workspace database is damaged, preserves a healthy sibling, and allows overwriting the damaged Workspace via backup restore', async () => {
    const { owner, administrator, dataRoot } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const goodReqId = randomUUID();
    const goodWorkspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Healthy Sibling Workspace', requestId: goodReqId },
        owner.session,
        goodReqId
      )
    ).id as string;

    const badReqId = randomUUID();
    const badWorkspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'Damaged Archived Workspace', requestId: badReqId },
        owner.session,
        badReqId
      )
    ).id as string;

    const originalThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId: badWorkspaceId, name: 'Backed Up Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const backupId = allocateEntityId('wsbak');
    expect(
      ok(
        await retryCall(
          core,
          'workspace.backup-capture',
          { workspaceId: badWorkspaceId, backupId, purpose: 'backup' },
          administrator.session
        )
      ).disposition
    ).toBe('sealed');

    ok(await retryCall(core, 'workspace.archive', { workspaceId: badWorkspaceId }, owner.session));
    await core.stop();

    // Corrupt the archived database on disk.
    const badDbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', badWorkspaceId),
      badWorkspaceId,
      1
    );
    writeFileSync(badDbPath, 'corrupted-archived-database-bytes', 'utf8');

    // Core MUST still start; healthy sibling stays usable; damaged Workspace stays archived and held.
    core = await startCore({ dataRoot, mode: 'server', identified: true });

    const siblingThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId: goodWorkspaceId, name: 'Healthy Sibling Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(siblingThreadId).toBeTruthy();

    // Damaged archived Workspace is held at boot (cannot be read or unarchived) and stays archived in registry.
    const refusedRead = await retryCall(
      core,
      'thread.list',
      { workspaceId: badWorkspaceId },
      administrator.session
    );
    expect(refusedRead.status).toBe(409);
    expect(refusedRead.body?.code).toBe('recovery_required');

    const refusedUnarchive = await retryCall(
      core,
      'workspace.unarchive',
      { workspaceId: badWorkspaceId },
      administrator.session
    );
    expect(refusedUnarchive.status).toBe(409);
    expect(refusedUnarchive.body?.code).toBe('recovery_required');

    const registryState = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const row = registryState
        .prepare('SELECT lifecycle_state AS state FROM workspace_registry WHERE workspace_id = ?')
        .get(badWorkspaceId) as { state: string };
      expect(row.state).toBe('archived');
    } finally {
      registryState.close();
    }

    // Overwrite-restore still works against the damaged archived Workspace.
    const damageOffer = await retryCall(
      core,
      'workspace.backup-restore',
      { workspaceId: badWorkspaceId, backupId, acknowledgeLostSafety: true },
      administrator.session
    );
    expect(damageOffer.status, damageOffer.raw).toBe(409);
    expect(damageOffer.body?.code, damageOffer.raw).toBe('workspace_damaged');
    const damageDigest = damageOffer.body?.details?.damageDigest as string;
    expect(damageDigest).toMatch(/^sha256:/);

    const restored = ok(
      await retryCall(
        core,
        'workspace.backup-restore',
        {
          workspaceId: badWorkspaceId,
          backupId,
          acknowledgeLostSafety: true,
          acceptDamagedState: damageDigest,
        },
        administrator.session
      )
    );
    expect(restored.disposition).toBe('restored');

    // Immediately usable in the same running Core after restore replaces the damaged generation.
    const restoredThreads = ok(
      await retryCall(core, 'thread.list', { workspaceId: badWorkspaceId }, owner.session)
    );
    expect(
      (restoredThreads.items as Array<{ id: string }>).some((item) => item.id === originalThreadId)
    ).toBe(true);
    const postRestoreThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId: badWorkspaceId, name: 'Post Restore Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(postRestoreThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('migrates a pre-upgrade Workspace returned by boot W2 restore reversal, leaves it clean at rest, and supports read, unarchive, and write', async () => {
    const { owner, administrator, dataRoot } = await seedTeam();
    let core = await startCore({ dataRoot, mode: 'server', identified: true });

    const createReqId = randomUUID();
    const workspaceId = ok(
      await retryCall(
        core,
        'workspace.create',
        { name: 'W2 Reversal Upgrade Workspace', requestId: createReqId },
        owner.session,
        createReqId
      )
    ).id as string;

    const threadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'Before Interrupted Restore', visibility: 'workspace' },
        owner.session
      )
    ).id as string;

    const backupId = allocateEntityId('wsbak');
    const captured = ok(
      await retryCall(
        core,
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    expect(captured.disposition).toBe('sealed');
    const manifestDigest = (captured.capture as { readonly manifestDigest: string }).manifestDigest;

    ok(await retryCall(core, 'workspace.archive', { workspaceId }, owner.session));
    await core.stop();

    // Enter W7 restoring and simulate a crash after the predecessor moved into the restore slot,
    // with the predecessor database still at pre-upgrade 0000_baseline.
    const adminCaller = {
      kind: 'user' as const,
      userId: administrator.userId,
      isDeploymentAdministrator: true,
    };
    const client = getCoreStorageClient(dataRoot);
    const coreDb = coreTarget(dataRoot);
    const pre = await client.read(coreDb, workspaceStorageOperations.ops.restorePreflightRead, {
      caller: adminCaller,
      preflight: { dataRoot, workspaceId },
    });
    const restoreReqId = randomUUID();
    const w7 = await client.write(coreDb, workspaceStorageOperations.ops.restoreStartCommit, {
      caller: adminCaller,
      start: {
        dataRoot,
        workspaceId,
        expectedRegistryRevision: pre.record.registryRevision,
        requestId: restoreReqId,
        backupId,
        acknowledgeLostSafety: true,
        sourceManifestDigest: manifestDigest,
        preservationBackupId: allocateEntityId('wsbak'),
        preservationManifestDigest: manifestDigest,
      },
    });
    const w7Rev = w7.value.registryRevision;
    await fileWorkerStageWorkspaceRestoreTree({
      dataRoot,
      workspaceId,
      backupId,
      w7Revision: w7Rev,
      previousGeneration: 1,
      nextGeneration: 2,
      restoredBy: { userId: administrator.userId, requestId: restoreReqId },
      ownerUserId: owner.userId,
      failedChecks: [],
      expectedPurposes: ['backup', 'preservation'],
    });
    await shutdownAllCoreStorageClients();

    const liveWorkspaceDir = join(dataRoot, 'workspaces', workspaceId);
    const predecessorDir = workspaceRestorePredecessorDir(dataRoot, workspaceId, w7Rev);
    renameSync(liveWorkspaceDir, predecessorDir);
    const predecessorDbPath = workspaceGenerationPath(predecessorDir, workspaceId, 1);
    rewindWorkspaceDbToBaseline(predecessorDbPath);
    const beforeUpgrade = readWorkspaceMigrationState(predecessorDbPath);
    expect(beforeUpgrade.migrationCount).toBe(1);
    expect(beforeUpgrade.hasStopRequestedAt).toBe(false);
    expect(beforeUpgrade.droppedTablesPresent).toEqual([...WORKSPACE_0001_DROPPED_TABLES]);

    // Restart Core: boot recovery runs W2 and must migrate the returned archived Workspace before serving it.
    core = await startCore({ dataRoot, mode: 'server', identified: true });

    const returnedDbPath = workspaceGenerationPath(liveWorkspaceDir, workspaceId, 1);
    const isolatedDir = mkdtempSync(join(tmpdir(), 'openkit-w2-mainfile-'));
    cleanupPaths.push(isolatedDir);
    const isolatedCopy = join(isolatedDir, 'w2-returned.sqlite');
    copyFileSync(returnedDbPath, isolatedCopy);
    const afterUpgrade = readWorkspaceMigrationState(isolatedCopy);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);
    expect(afterUpgrade.hasStopRequestedAt).toBe(true);
    expect(existsSync(`${returnedDbPath}-wal`)).toBe(false);
    expect(existsSync(`${returnedDbPath}-shm`)).toBe(false);

    // Immediately readable while archived, including queries that require 0002 columns.
    const listedWhileArchived = ok(
      await retryCall(core, 'thread.list', { workspaceId }, owner.session)
    );
    expect(
      (listedWhileArchived.items as Array<{ id: string }>).some((item) => item.id === threadId)
    ).toBe(true);
    const vaultUses = ok(await retryCall(core, 'vault.use-list', { workspaceId }, owner.session));
    expect(Array.isArray(vaultUses.vaultUseRecords)).toBe(true);

    // Unarchive back to active and write immediately in the same running Core.
    ok(await retryCall(core, 'workspace.unarchive', { workspaceId }, owner.session));
    const afterUnarchiveThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After W2 Unarchive Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(afterUnarchiveThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);

  it('migrates a pre-upgrade staged gen-1 Workspace activated by boot first-create W1 before serving it', async () => {
    const { owner, dataRoot } = await seedTeam();
    const initialCore = await startCore({ dataRoot, mode: 'server', identified: true });
    await initialCore.stop();

    // Reserve and stage gen 1 without committing W1, then rewind gen 1 to pre-upgrade 0000_baseline.
    const client = getCoreStorageClient(dataRoot);
    const coreDb = coreTarget(dataRoot);
    const ownerCaller = {
      kind: 'user' as const,
      userId: owner.userId,
      isDeploymentAdministrator: false,
    };
    const reserved = await client.write(
      coreDb,
      workspaceStorageOperations.ops.workspaceCreateReserve,
      {
        caller: ownerCaller,
        create: { requestId: randomUUID(), name: 'W1 Recovery Upgrade Workspace' },
      }
    );
    const workspaceId = reserved.value.workspaceId;
    await client.write(coreDb, workspaceStorageOperations.ops.generationStage, {
      caller: CORE_CALLER,
      stage: {
        dataRoot,
        workspaceId,
        ownerUserId: owner.userId,
        generation: 1,
        name: 'W1 Recovery Upgrade Workspace',
        workspaceKind: 'general',
      },
    });
    await shutdownAllCoreStorageClients();

    const dbPath = workspaceGenerationPath(
      join(dataRoot, 'workspaces', workspaceId),
      workspaceId,
      1
    );
    rewindWorkspaceDbToBaseline(dbPath);
    const beforeUpgrade = readWorkspaceMigrationState(dbPath);
    expect(beforeUpgrade.migrationCount).toBe(1);
    expect(beforeUpgrade.hasStopRequestedAt).toBe(false);
    expect(beforeUpgrade.droppedTablesPresent).toEqual([...WORKSPACE_0001_DROPPED_TABLES]);

    // Restart Core: boot recovery activates W1 and must migrate gen 1 before serving it.
    const core = await startCore({ dataRoot, mode: 'server', identified: true });

    const afterUpgrade = readWorkspaceMigrationState(dbPath);
    expect(afterUpgrade.migrationCount).toBe(WORKSPACE_JOURNAL.entries.length);
    for (const trigger of WORKSPACE_0001_TRIGGERS) {
      expect(afterUpgrade.triggerNames).toContain(trigger);
    }
    expect(afterUpgrade.droppedTablesPresent).toEqual([]);
    expect(afterUpgrade.hasStopRequestedAt).toBe(true);

    // Immediately usable for reads requiring 0002 columns and writes without a second restart.
    const vaultUses = ok(await retryCall(core, 'vault.use-list', { workspaceId }, owner.session));
    expect(Array.isArray(vaultUses.vaultUseRecords)).toBe(true);
    const createdThreadId = ok(
      await retryCall(
        core,
        'thread.create',
        { workspaceId, name: 'After W1 Boot Upgrade Thread', visibility: 'workspace' },
        owner.session
      )
    ).id as string;
    expect(createdThreadId).toBeTruthy();

    await core.stop();
  }, 120_000);
});
