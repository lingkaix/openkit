import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mutateNanoHostRuntimeTargetOffMain } from '../runtime/nanohost-lifecycle.js';
import {
  prepareWorkerStorageContributor,
  type WorkerStorageLayout,
} from '../runtime/worker-storage-binding-records.js';
import { type Core, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { mutateWorkerStorageBindingOffMain } from './worker-storage-binding-storage-ops.js';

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

function baselineCreateTableSql(tableName: string): string {
  const baselineSql = readFileSync(join(WORKSPACE_DRIZZLE_DIR, '0000_baseline.sql'), 'utf8');
  const statements = baselineSql.split('--> statement-breakpoint');
  const found = statements.find((statement) =>
    new RegExp(`CREATE\\s+TABLE\\s+[\\\`"]?${tableName}[\\\`"]?\\s*\\(`, 'i').test(statement)
  );
  if (!found) {
    throw new Error(`Could not find baseline CREATE TABLE statement for ${tableName}.`);
  }
  return found.trim();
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
    return { migrationCount, triggerNames, droppedTablesPresent };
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
});
