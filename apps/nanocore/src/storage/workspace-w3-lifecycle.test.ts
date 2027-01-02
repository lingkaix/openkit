// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recordWorkspaceEvidenceBundle } from '../files/evidence-bundle-records.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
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
import { openWorkspaceDb } from './db.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

let seededTeam: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  seededTeam = await seedTeam();
});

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
  it('enforces archive, unarchive, and delete authority, legal holds, crash closure, and exact replay', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    let core = await startCore({ dataRoot, mode: 'server', identified: true });
    const { workspaceId, owner, member, administrator } = seededTeam;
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

    // Active legal hold recorded through the evidence owner blocks deletion.
    await core.stop();
    const heldRoot = await copyRoot(dataRoot);
    const hold = openWorkspaceDb(heldRoot, workspaceId);
    try {
      recordWorkspaceEvidenceBundle(hold, {
        id: 'evb_01a29bf6-0000-7000-8000-000000000099',
        workspaceId,
        threadId: null,
        goalId: null,
        turnId: null,
        launchId: null,
        backendType: null,
        sourceKind: 'operator',
        summary: 'Hold',
        rawEvidenceRefs: [],
        redactedEvidenceRefs: [],
        contentDigests: [],
        retentionClass: 'legal-hold',
        sensitivityClass: 'restricted',
        importStatus: 'verified',
        requiredFeatures: [],
        createdAt: new Date().toISOString(),
      });
    } finally {
      hold.sqlite.close();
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
    core = await startCore({ dataRoot, mode: 'server', identified: true });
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

  it('captures, verifies, downloads, restores a Workspace backup with captured membership, rejects damaged bundles, and recovers from interrupted capture staging', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    let core = await startCore({ dataRoot, mode: 'server', identified: true });
    const { workspaceId, owner, member, administrator } = seededTeam;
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

    const downloadResponse = await core.send(
      '/api/app/operations/workspace.backup-download',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, backupId }),
      },
      administrator.session
    );
    expect(downloadResponse.status).toBe(200);
    const compressedArchive = Buffer.from(await downloadResponse.arrayBuffer());
    const tarBytes = zstdDecompressSync(compressedArchive);
    expect(tarBytes.includes(Buffer.from('manifest.json'))).toBe(true);
    expect(tarBytes.includes(Buffer.from(backupId))).toBe(true);
    expect(tarBytes.includes(Buffer.from('db/workspace.sqlite'))).toBe(true);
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

    expect(
      (await core.call('thread.read', { workspaceId, threadId: content.threadId }, member.session))
        .status
    ).toBe(403);

    // Archive, then test damaged backup refusal on a copy.
    ok(await core.call('workspace.archive', { workspaceId }, owner.session));
    const input = await reviewedRestore(core, workspaceId, backupId, administrator.session);
    await core.stop();

    const damagedRoot = await copyRoot(dataRoot);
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
    const damagedVerify = await damagedCore.call(
      'workspace.backup-verify',
      { workspaceId, backupId },
      administrator.session
    );
    expect(damagedVerify.status, damagedVerify.raw).toBe(400);
    expect(damagedVerify.body.code).toBe('invalid_request');
    expect(damagedVerify.body.message).toMatch(/integrity/i);
    const damagedRestore = await damagedCore.call(
      'workspace.backup-restore',
      input,
      administrator.session
    );
    expect(damagedRestore.status, damagedRestore.raw).toBe(400);
    expect(damagedRestore.body.code).toBe('invalid_request');
    expect(damagedRestore.body.message).toMatch(/integrity/i);
    // Archived Workspace remained untouched after refused restore.
    ok(await damagedCore.call('workspace.unarchive', { workspaceId }, owner.session));
    const untouchedThreads = ok(
      await damagedCore.call('thread.list', { workspaceId }, owner.session)
    );
    expect(untouchedThreads.items.map((t: { name: string }) => t.name)).toContain(
      'Post-backup Thread'
    );
    await damagedCore.stop();

    // Simulate interrupted capture staging in both the private staging directory and legacy capture prefix; confirm Core boots and reaps both without touching the sealed backup.
    const activeStageDir = join(
      dataRoot,
      'server',
      'backups',
      '.staging',
      'workspaces',
      workspaceId,
      'stage-crashed123'
    );
    await mkdir(join(activeStageDir, 'db'), { recursive: true });
    await writeFile(join(activeStageDir, 'db', 'workspace.sqlite'), 'partial-crash-bytes');
    const legacyStageDir = join(
      dataRoot,
      'server',
      'backups',
      'workspaces',
      workspaceId,
      'workspace-capture-crashed123'
    );
    await mkdir(join(legacyStageDir, 'db'), { recursive: true });
    await writeFile(join(legacyStageDir, 'db', 'workspace.sqlite'), 'partial-crash-bytes');

    core = await startCore({ dataRoot, mode: 'server', identified: true });
    expect(existsSync(activeStageDir)).toBe(false);
    expect(existsSync(legacyStageDir)).toBe(false);

    // Restore intact backup, crash/restart, verify content restored, post-backup thread gone, captured membership restored.
    const restoredReply = await core.call(
      'workspace.backup-restore',
      await reviewedRestore(core, workspaceId, backupId, administrator.session),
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
    ).toBe(200);
  });

  it('creates, verifies, and restores a whole-deployment backup and isolates damaged Workspace storage', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    let core = await startCore({ dataRoot, mode: 'server' });
    const { workspaceId, owner, administrator } = seededTeam;
    const content = await seedWorkspaceWithContent(core, workspaceId, owner.session);
    const otherId = ok(
      await core.call('workspace.create', { name: 'Other Healthy' }, owner.session)
    ).id as string;

    const { backupId } = ok(await core.call('backup.create', {}, administrator.session));
    ok(await core.call('backup.verify', { backupId }, administrator.session));
    ok(await core.call('workspace.create', { name: 'After Deployment Backup' }, owner.session));
    await core.stop();

    // Restore whole deployment backup onto an empty target using openkit-restore CLI.
    const backupRoot = join(`${dataRoot}.backups`, backupId);
    const restoredTarget = join(dirname(dataRoot), `restored-${randomUUID()}`);
    const cli = await runRestoreCommand(
      '--backup-root',
      backupRoot,
      '--data-root',
      restoredTarget,
      '--replaces',
      dataRoot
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

    // Storage-damage isolation: damaging the exact Workspace database refuses reads with recovery_required while keeping Core booting and otherId listable.
    const damagedRoot = await copyRoot(dataRoot);
    const targetDbPath = workspaceGenerationPath(
      workspaceLiveDir(damagedRoot, workspaceId),
      workspaceId,
      1
    );
    expect((await readFile(targetDbPath)).subarray(0, 15).toString()).toBe('SQLite format 3');
    const file = await open(targetDbPath, 'r+');
    try {
      await file.write(Buffer.alloc(4096, 0xa5), 0, 4096, 0);
    } finally {
      await file.close();
    }
    core = await startCore({ dataRoot: damagedRoot, mode: 'server' });
    const damagedRead = await core.call(
      'thread.read',
      { workspaceId, threadId: content.threadId },
      owner.session
    );
    expect(damagedRead.status, damagedRead.raw).toBe(409);
    expect(damagedRead.body.code).toBe('recovery_required');
    const listedHealthy = await core.call('workspace.list', {}, owner.session);
    expect(ok(listedHealthy).items.length).toBeGreaterThan(0);
    expect(listedHealthy.raw).toContain(otherId);
  });
});
