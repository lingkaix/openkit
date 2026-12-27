// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  ok,
  openSession,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { contentDigest, importFile } from '../test-support/workspace-content.js';

afterAll(disposeCores);

async function seedWorkspaceWithContent(
  core: Core,
  workspaceId: string,
  session: Readonly<Record<string, string>>
) {
  const thread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'W3 Launch Thread', visibility: 'workspace' },
      session
    )
  );
  const material = ok(
    await core.call(
      'material.create',
      { workspaceId, title: 'W3 Material', kind: 'markdown', sensitivity: 'internal' },
      session
    )
  );
  const materialBody = 'Accepted W3 Material payload';
  const revision = ok(
    await core.call(
      'material.revision-save',
      {
        workspaceId,
        materialId: material.materialId,
        expectedRevisionId: null,
        content: materialBody,
        contentDigest: contentDigest(materialBody),
      },
      session
    )
  );
  const imported = ok(
    await importFile(core, workspaceId, { title: 'w3.txt', bytes: 'W3 file bytes' }, session)
  );
  return {
    threadId: thread.id as string,
    materialId: material.materialId as string,
    revisionId: revision.revisionId as string,
    artifactId: imported.id as string,
  };
}

describe('Workspace W-3 lifecycle, backup/restore, legal holds, and deployment backup', () => {
  it('enforces archive/unarchive/delete authority (SUP-WS-DELETE-RIGHTS-1222), legal holds (RG-A3), crash closure, and exact replay', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const { workspaceId, owner, member, administrator } = team;
    const content = await seedWorkspaceWithContent(core, workspaceId, owner.session);

    // Archive -> unarchive -> archive round-trip.
    expect(ok(await core.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
      'archived'
    );
    expect(
      (await core.call('thread.read', { workspaceId, threadId: content.threadId }, owner.session))
        .status
    ).toBe(200);
    expect(ok(await core.call('workspace.unarchive', { workspaceId }, owner.session)).state).toBe(
      'active'
    );
    expect(ok(await core.call('workspace.archive', { workspaceId }, owner.session)).state).toBe(
      'archived'
    );

    const listed = ok(await core.call('workspace.list', {}, owner.session));
    const rev = listed.items.find(
      (entry: { workspace: { id: string } }) => entry.workspace.id === workspaceId
    ).registryRevision as number;

    // Ordinary member is refused (403), wrong confirmation (400), stale revision (409).
    const memberDelete = await core.call(
      'workspace.delete',
      {
        workspaceId,
        expectedRegistryRevision: rev,
        confirmation: `permanently-delete-workspace:${workspaceId}:${rev}`,
      },
      member.session
    );
    expect(memberDelete.status, memberDelete.raw).toBe(403);

    const badConfirm = await core.call(
      'workspace.delete',
      { workspaceId, expectedRegistryRevision: rev, confirmation: 'yes' },
      owner.session
    );
    expect(badConfirm.status).toBe(400);

    const staleRev = await core.call(
      'workspace.delete',
      {
        workspaceId,
        expectedRegistryRevision: rev - 1,
        confirmation: `permanently-delete-workspace:${workspaceId}:${rev - 1}`,
      },
      owner.session
    );
    expect(staleRev.status).toBe(409);

    // RG-A3: active legal hold in evidence_bundles blocks deletion.
    await core.stop();
    const heldRoot = await copyRoot(team.dataRoot);
    const wsDbFile = join(
      heldRoot,
      'workspaces',
      workspaceId,
      'db',
      `ws_${workspaceId}.gen_1.sqlite`
    );
    const wsDb = new Database(wsDbFile);
    try {
      wsDb
        .prepare(
          `INSERT INTO evidence_bundles (
             evidence_bundle_id, workspace_id, source_kind, summary,
             raw_evidence_refs_json, redacted_evidence_refs_json, content_digests_json,
             retention_class, sensitivity_class, import_status, required_features_json, created_at
           ) VALUES (?, ?, 'operator', 'Hold', '[]', '[]', '{}', 'legal-hold', 'internal', 'native', '[]', ?)`
        )
        .run('evb_01a29bf6-0000-7000-8000-000000000099', workspaceId, new Date().toISOString());
    } finally {
      wsDb.close();
    }
    const heldCore = await startCore({ dataRoot: heldRoot, mode: 'server', identified: true });
    const heldDelete = await heldCore.call(
      'workspace.delete',
      {
        workspaceId,
        expectedRegistryRevision: rev,
        confirmation: `permanently-delete-workspace:${workspaceId}:${rev}`,
      },
      administrator.session
    );
    expect(heldDelete.status, heldDelete.raw).toBe(409);
    expect(heldDelete.body.code).toBe('workspace_deletion_blocked');
    await heldCore.stop();

    // Unheld Workspace deletes cleanly for owner, stays closed across crash/restart, and replays identically.
    core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const deleteReqId = randomUUID();
    const deleted = ok(
      await core.call(
        'workspace.delete',
        {
          workspaceId,
          expectedRegistryRevision: rev,
          confirmation: `permanently-delete-workspace:${workspaceId}:${rev}`,
        },
        owner.session,
        deleteReqId
      )
    );
    expect(deleted.deletion).toMatchObject({ workspaceId, status: 'deleted', phase: 'cleaned' });

    await core.kill();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });
    expect(
      (await core.call('thread.read', { workspaceId, threadId: content.threadId }, owner.session))
        .status
    ).toBeGreaterThanOrEqual(400);
    expect(
      (await core.call('workspace.unarchive', { workspaceId }, administrator.session)).status
    ).toBeGreaterThanOrEqual(400);
    const replayed = ok(
      await core.call(
        'workspace.delete',
        {
          workspaceId,
          expectedRegistryRevision: rev,
          confirmation: `permanently-delete-workspace:${workspaceId}:${rev}`,
        },
        owner.session,
        deleteReqId
      )
    );
    expect(replayed.deletion).toMatchObject({ workspaceId, status: 'deleted' });
  });

  it('captures, verifies, downloads, restores Workspace backup with live membership reconciliation, rejects damaged bundles, and recovers from interrupted capture staging (RG-TA-6)', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const { workspaceId, owner, member, administrator } = team;
    const content = await seedWorkspaceWithContent(core, workspaceId, owner.session);
    const backupId = 'wsbak_01a29bf6-0000-7000-8000-000000000010';

    // Non-admins refused (403).
    expect(
      (
        await core.call(
          'workspace.backup-capture',
          { workspaceId, backupId, purpose: 'backup' },
          owner.session
        )
      ).status
    ).toBe(403);

    const capturedReply = await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId, purpose: 'backup' },
      administrator.session
    );
    expect(capturedReply.status, `${capturedReply.raw}\nCORE OUTPUT:\n${core.output()}`).toBe(200);
    const captured = ok(capturedReply);
    expect(captured.disposition).toBe('sealed');

    const verified = ok(
      await core.call('workspace.backup-verify', { workspaceId, backupId }, administrator.session)
    );
    expect(verified.disposition).toBe('verified');

    const download = await core.call(
      'workspace.backup-download',
      { workspaceId, backupId },
      administrator.session
    );
    expect(download.status).toBe(200);
    expect(download.raw.length).toBeGreaterThan(200);
    expect(
      (await core.call('workspace.backup-download', { workspaceId, backupId }, owner.session))
        .status
    ).toBe(403);

    // Post-backup Thread + remove member.
    ok(
      await core.call(
        'thread.create',
        { workspaceId, name: 'Post-backup Thread', visibility: 'workspace' },
        owner.session
      )
    );
    const members = ok(await core.call('workspace.member-list', { workspaceId }, owner.session));
    const memberEntry = members.items.find(
      (entry: { userId: string }) => entry.userId === member.userId
    );
    ok(
      await core.call(
        'workspace.member-remove',
        { workspaceId, targetUserId: member.userId, expectedRevision: memberEntry.revision },
        owner.session
      )
    );

    // Restore refused while Active (409).
    const activeRestore = await core.call(
      'workspace.backup-restore',
      { workspaceId, backupId, acknowledgeLostSafety: true },
      administrator.session
    );
    expect(activeRestore.status).toBe(409);

    // Archive, then test damaged backup refusal on a copy.
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    await core.stop();

    const damagedRoot = await copyRoot(team.dataRoot);
    const bundleDbPath = join(
      damagedRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      backupId,
      'db',
      'workspace.sqlite'
    );
    const dbStat = await stat(bundleDbPath);
    const fh = await open(bundleDbPath, 'r+');
    try {
      const byte = Buffer.alloc(1);
      const mid = Math.floor(dbStat.size / 2);
      await fh.read(byte, 0, 1, mid);
      byte[0] = byte[0]! ^ 0xff;
      await fh.write(byte, 0, 1, mid);
    } finally {
      await fh.close();
    }
    const damagedCore = await startCore({
      dataRoot: damagedRoot,
      mode: 'server',
      identified: true,
    });
    expect(
      (
        await damagedCore.call(
          'workspace.backup-verify',
          { workspaceId, backupId },
          administrator.session
        )
      ).status
    ).toBeGreaterThanOrEqual(400);
    expect(
      (
        await damagedCore.call(
          'workspace.backup-restore',
          { workspaceId, backupId, acknowledgeLostSafety: true },
          administrator.session
        )
      ).status
    ).toBeGreaterThanOrEqual(400);
    // Archived Workspace remained untouched after refused restore.
    ok(await damagedCore.call('workspace.unarchive', { workspaceId }, owner.session));
    const untouchedThreads = ok(
      await damagedCore.call('thread.list', { workspaceId }, owner.session)
    );
    expect(untouchedThreads.items.map((t: { name: string }) => t.name)).toContain(
      'Post-backup Thread'
    );
    await damagedCore.stop();

    // RG-TA-6: simulate interrupted capture staging dir with workspace.sqlite, confirm Core boots and reaps it.
    const crashStageDbDir = join(
      team.dataRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      'workspace-capture-crashed123',
      'db'
    );
    await mkdir(crashStageDbDir, { recursive: true });
    await writeFile(join(crashStageDbDir, 'workspace.sqlite'), 'partial-crash-bytes');

    core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    expect(
      existsSync(
        join(
          team.dataRoot,
          'server',
          'backups',
          'workspaces',
          workspaceId,
          'workspace-capture-crashed123'
        )
      )
    ).toBe(false);

    // Restore intact backup, crash/restart, verify content restored, post-backup thread gone, removed member still 403.
    const restoredReply = await core.call(
      'workspace.backup-restore',
      { workspaceId, backupId, acknowledgeLostSafety: true },
      administrator.session
    );
    expect(restoredReply.status, `${restoredReply.raw}\nCORE OUTPUT:\n${core.output()}`).toBe(200);
    const restored = ok(restoredReply);
    expect(restored.disposition).toBe('restored');
    await core.kill();
    core = await startCore({ dataRoot: core.dataRoot, mode: 'server', identified: true });

    const threadsAfter = ok(await core.call('thread.list', { workspaceId }, owner.session));
    const threadNames = threadsAfter.items.map((t: { name: string }) => t.name);
    expect(threadNames).toContain('W3 Launch Thread');
    expect(threadNames).not.toContain('Post-backup Thread');
    expect(
      (await core.call('thread.read', { workspaceId, threadId: content.threadId }, member.session))
        .status
    ).toBe(403);
  });

  it('creates, verifies, and restores a whole-deployment backup (RG-TA-10) and isolates damaged Workspace storage', async () => {
    const team = await seedTeam();
    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
    const { workspaceId, owner, administrator } = team;
    const content = await seedWorkspaceWithContent(core, workspaceId, owner.session);
    const otherId = ok(
      await core.call('workspace.create', { name: 'Other Healthy' }, owner.session)
    ).id as string;

    const { backupId } = ok(await core.call('backup.create', {}, administrator.session));
    ok(await core.call('backup.verify', { backupId }, administrator.session));
    ok(await core.call('workspace.create', { name: 'After Deployment Backup' }, owner.session));
    await core.stop();

    // Restore whole deployment backup onto an empty target using openkit-restore CLI.
    const backupRoot = join(`${team.dataRoot}.backups`, backupId);
    const restoredTarget = join(dirname(team.dataRoot), `restored-${randomUUID()}`);
    const cli = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      restoredTarget,
      '--replaces',
      team.dataRoot
    );
    expect(cli.code, cli.output).toBe(0);

    const restoredCore = await startCore({ dataRoot: restoredTarget, mode: 'server' });
    const reopenedOwner = await openSession(restoredCore, 'owner');
    const restoredListReply = await restoredCore.call('workspace.list', {}, reopenedOwner.session);
    ok(restoredListReply);
    expect(restoredListReply.raw).not.toContain('After Deployment Backup');
    expect(
      ok(
        await restoredCore.call(
          'material.revision-read',
          { workspaceId, materialId: content.materialId, revisionId: content.revisionId },
          reopenedOwner.session
        )
      ).revision.content
    ).toBe('Accepted W3 Material payload');
    await restoredCore.stop();

    // Storage-damage isolation: damaging one Workspace DB keeps Core booting and otherId listable.
    const damagedRoot = await copyRoot(team.dataRoot);
    const dbDir = join(damagedRoot, 'workspaces', workspaceId, 'db');
    for (const entry of await readdir(dbDir)) {
      const fullPath = join(dbDir, entry);
      if ((await readFile(fullPath)).subarray(0, 15).toString() === 'SQLite format 3') {
        const file = await open(fullPath, 'r+');
        try {
          await file.write(Buffer.alloc(4096, 0xa5), 0, 4096, 0);
        } finally {
          await file.close();
        }
      }
    }
    core = await startCore({ dataRoot: damagedRoot, mode: 'server' });
    expect(
      (await core.call('thread.read', { workspaceId, threadId: content.threadId }, owner.session))
        .status
    ).toBeGreaterThanOrEqual(400);
    const listedHealthy = await core.call('workspace.list', {}, owner.session);
    expect(ok(listedHealthy).items.length).toBeGreaterThan(0);
    expect(listedHealthy.raw).toContain(otherId);
  });
});
