// openkit-test-platform: posix
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import {
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { sealDataRootBackup } from '../workspace/data-root-backup.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot } from './db.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  serverStoragePath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';

const cleanupDirs: string[] = [];

afterAll(async () => {
  await disposeCores();
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('RC9 restore mechanism boundaries and retained format invariants', () => {
  it('refuses boot when .restore-in-progress (present or absent target) or .restore-previous exists, preventing an empty substitute (A-FLT-64, A-STO-34)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-restore-boot-hold-'));
    cleanupDirs.push(dir);

    // 1. Target absent + .restore-in-progress present (crash between moving original aside and publishing staging).
    const absentTarget = join(dir, 'absent-data');
    writeFileSync(
      `${absentTarget}.restore-in-progress`,
      JSON.stringify({
        dataRoot: absentTarget,
        replacedRoot: `${absentTarget}.replaced-20261228T000000Z-deadbeef`,
        stagingRoot: `${absentTarget}.restore-staging`,
        backupId: 'bak_test',
      }),
      { mode: 0o600 }
    );
    await expect(admitDataRootForBoot(absentTarget)).rejects.toThrow(
      'A previous restore did not finish'
    );
    expect(existsSync(absentTarget)).toBe(false);

    // 2. Target present + .restore-in-progress present.
    const presentTarget = join(dir, 'present-data');
    mkdirSync(presentTarget, { recursive: true });
    writeFileSync(
      `${presentTarget}.restore-in-progress`,
      JSON.stringify({
        dataRoot: presentTarget,
        replacedRoot: `${presentTarget}.replaced-20261228T000000Z-cafe0001`,
        stagingRoot: `${presentTarget}.restore-staging`,
        backupId: 'bak_test_2',
      }),
      { mode: 0o600 }
    );
    await expect(admitDataRootForBoot(presentTarget)).rejects.toThrow(
      'A previous restore did not finish'
    );

    // 3. Target present + legacy .restore-previous present.
    const legacyTarget = join(dir, 'legacy-data');
    mkdirSync(legacyTarget, { recursive: true });
    mkdirSync(`${legacyTarget}.restore-previous`, { recursive: true });
    await expect(admitDataRootForBoot(legacyTarget)).rejects.toThrow(
      'Restore predecessor already exists'
    );
  });

  it('revokes every copied Channel Token on readable-Core whole restore with a system Audit record and preserves deploymentId lineage (A-STO-123, A-FLT-98)', async () => {
    const team = await seedTeam();
    const { dataRoot, owner, workspaceId } = team;
    const originalDeploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const channelTokenId = allocateEntityId('tok');
    const channelTokenSecret = createOpenKitAccessTokenSecret();
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 86_400_000).toISOString();

    // Seed an active Channel Token in Core before backup (exact ChannelTokenGrant shape).
    {
      const db = new Database(coreDbPath(dataRoot));
      try {
        db.prepare(
          `INSERT INTO openkit_access_tokens (
             token_id, token_hash, owner_user_id, scope, schema_version, workspace_ids_json,
             status, issued_at, expires_at, issuer_ref_json, principal_ref_json
           ) VALUES (?, ?, ?, 'workspace', 1, ?, 'active', ?, ?, ?, ?)`
        ).run(
          channelTokenId,
          hashOpenKitAccessTokenSecret(channelTokenSecret),
          owner.userId,
          JSON.stringify([workspaceId]),
          nowIso,
          expiresAt,
          JSON.stringify({ kind: 'user', id: owner.userId }),
          JSON.stringify({
            kind: 'integration',
            id: channelTokenId,
            channel: { id: 'ch_test_restore', ends: `sha256:${'a'.repeat(64)}` },
          })
        );
      } finally {
        db.close();
      }
    }

    // Capture a sealed cold backup while the Channel Token is genuinely active in Core (before any boot-time Channel cleanup).
    const backupId = allocateEntityId('drb');
    const sourceBackupRoot = join(await fixtureRoot(), 'channel-token-backup');
    const captured = await captureDataRoot({
      dataRoot,
      backupRoot: sourceBackupRoot,
      earlier: null,
      isHeld: true,
    });
    await sealDataRootBackup({
      backupId,
      backupRoot: sourceBackupRoot,
      captured,
      startedAt: nowIso,
    });

    // Restore onto a readable copy of the same deployment while the Channel Token is active on both sides.
    const targetRoot = await copyRoot(dataRoot);
    const localBackup = await copyRoot(sourceBackupRoot);
    {
      const checkDb = new Database(coreDbPath(targetRoot), { readonly: true });
      try {
        expect(
          checkDb
            .prepare('SELECT status FROM openkit_access_tokens WHERE token_id = ?')
            .get(channelTokenId)
        ).toEqual({ status: 'active' });
      } finally {
        checkDb.close();
      }
    }
    const res = await runRestoreCommand('--backup-root', localBackup, '--data-root', targetRoot);
    expect(res.code, res.output).toBe(0);

    // Existing deploymentId and backup lineage survive whole-deployment restore.
    expect(readDataRootLayoutMarker(targetRoot).deploymentId).toBe(originalDeploymentId);

    // BEFORE booting Core, the copied Channel Token is already revoked and audited in core.sqlite.
    {
      const db = new Database(coreDbPath(targetRoot), { readonly: true });
      try {
        expect(
          db
            .prepare('SELECT status, revoked_at FROM openkit_access_tokens WHERE token_id = ?')
            .get(channelTokenId)
        ).toMatchObject({ status: 'revoked' });
        const revokeAudit = db
          .prepare(
            "SELECT action, resource, actor_json, summary FROM audit_events WHERE action = 'auth.token.revoke' AND resource = ?"
          )
          .get(`auth-token:${channelTokenId}`) as
          | { action: string; resource: string; actor_json: string; summary: string }
          | undefined;
        expect(revokeAudit).toBeDefined();
        expect(JSON.parse(revokeAudit!.actor_json)).toMatchObject({
          kind: 'system',
          id: 'openkit-restore',
        });
      } finally {
        db.close();
      }
    }

    // Booted Core refuses the copied Channel credential with 401.
    const booted = await startCore({ dataRoot: targetRoot, mode: 'server', identified: true });
    try {
      const channelCall = await booted.call('workspace.list', {}, { bearer: channelTokenSecret });
      expect(channelCall.status).toBe(401);
    } finally {
      await booted.stop();
    }
  }, 120_000);

  it('reports unknown later forgets and masks when replaced Knowledge/Memory stores cannot be compared (A-KNW-28)', async () => {
    const team = await seedTeam();
    const { dataRoot, administrator } = team;
    const initial = await startCore({ dataRoot, mode: 'server', identified: true });
    let backupId: string;
    try {
      const backup = ok(await initial.call('backup.create', {}, administrator.session)) as {
        backupId: string;
      };
      backupId = backup.backupId;
      ok(await initial.call('backup.verify', { backupId }, administrator.session));
    } finally {
      await initial.stop();
    }

    const sourceBackupRoot = join(`${dataRoot}.backups`, backupId);

    // 1. Damaged replaced server-knowledge DB -> unknownSuppressionOwners names server-knowledge and notice states unknown.
    const damagedTarget = await copyRoot(dataRoot);
    const skPath = serverStoragePath(damagedTarget, 'server-knowledge');
    mkdirSync(dirname(skPath), { recursive: true });
    writeFileSync(skPath, 'corrupt knowledge', 'utf8');
    const damagedBackup = await copyRoot(sourceBackupRoot);
    const damagedRun = await runRestoreCommand(
      '--backup-root',
      damagedBackup,
      '--data-root',
      damagedTarget
    );
    expect(damagedRun.code, damagedRun.output).toBe(0);
    const damagedSummary = JSON.parse(damagedRun.output) as {
      notice: string;
      notices: string[];
      reconciliation: { unknownSuppressionOwners: string[] };
    };
    expect(damagedSummary.reconciliation.unknownSuppressionOwners).toContain('server-knowledge');
    expect(damagedSummary.notice).toContain('unknown');
    expect(
      damagedSummary.notices.some(
        (n) => n.includes('Forgets and masks made after') && n.includes('server-knowledge')
      )
    ).toBe(true);

    // 2. --replaces none -> unknownSuppressionOwners covers server-knowledge and staged scopes.
    const noneTarget = join(await fixtureRoot(), 'knw-none');
    const noneBackup = await copyRoot(sourceBackupRoot);
    const noneRun = await runRestoreCommand(
      '--backup-root',
      noneBackup,
      '--data-root',
      noneTarget,
      '--replaces',
      'none'
    );
    expect(noneRun.code, noneRun.output).toBe(0);
    const noneSummary = JSON.parse(noneRun.output) as {
      notice: string;
      reconciliation: { unknownSuppressionOwners: string[] };
    };
    expect(noneSummary.reconciliation.unknownSuppressionOwners).toContain('server-knowledge');
    expect(noneSummary.reconciliation.unknownSuppressionOwners).toContain(
      `workspace:${team.workspaceId}`
    );
    expect(noneSummary.notice).toContain('unknown');
  }, 120_000);

  it('keeps single-Workspace preview and staging in agreement when live members and invitations is unreadable and allocates fresh membership IDs (A-POL-35)', async () => {
    const team = await seedTeam();
    const { dataRoot, administrator, member, workspaceId } = team;
    const initial = await startCore({ dataRoot, mode: 'server', identified: true });
    let backupId: string;
    let originalMemberStayId: string;
    try {
      const capturedBackupId = allocateEntityId('wsbak');
      ok(
        await initial.call(
          'workspace.backup-capture',
          { workspaceId, backupId: capturedBackupId, purpose: 'backup' },
          administrator.session
        )
      );
      backupId = capturedBackupId;
      ok(await initial.call('workspace.archive', { workspaceId }, administrator.session));
    } finally {
      await initial.stop();
    }

    // Record the captured member's membership_id, then corrupt a 'members and invitations' row
    // so family verification proves damage while the Workspace SQLite database stays openable.
    const liveDbPath = workspaceGenerationPath(
      workspaceLiveDir(dataRoot, workspaceId),
      workspaceId,
      1
    );
    {
      const db = new Database(liveDbPath);
      try {
        const row = db
          .prepare(
            'SELECT membership_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
          )
          .get(workspaceId, member.userId) as { membership_id: string };
        originalMemberStayId = row.membership_id;
        expect(originalMemberStayId).toBeTruthy();
        db.prepare(
          "UPDATE workspace_members SET joined_at = '' WHERE workspace_id = ? AND user_id = ?"
        ).run(workspaceId, member.userId);
      } finally {
        db.close();
      }
    }
    await shutdownCoreStorageClient(dataRoot, { drain: true });

    const restarted = await startCore({ dataRoot, mode: 'server', identified: true });
    try {
      const adminAfter = await openSession(restarted, 'administrator', 'sign-in');
      const firstPreview = ok(
        await restarted.call(
          'workspace.backup-restore-preview',
          { workspaceId, backupId },
          adminAfter.session
        )
      ) as {
        selected: {
          canRestore: boolean;
          kept: {
            kind: string;
            damageDigest: string | null;
            failedChecks: string[];
          };
        };
      };
      expect(firstPreview.selected.canRestore).toBe(false);
      expect(firstPreview.selected.kept.failedChecks).toContain('members and invitations');
      const damageDigest = firstPreview.selected.kept.damageDigest;
      expect(damageDigest).toBeTruthy();

      const acceptedPreview = ok(
        await restarted.call(
          'workspace.backup-restore-preview',
          { workspaceId, backupId, acceptDamagedState: damageDigest },
          adminAfter.session
        )
      ) as {
        selected: {
          canRestore: boolean;
          canonicalChoice: Record<string, unknown>;
        };
      };
      expect(acceptedPreview.selected.canRestore).toBe(true);

      const restored = await restarted.call(
        'workspace.backup-restore',
        {
          workspaceId,
          backupId,
          acceptDamagedState: damageDigest,
          confirmedChoice: acceptedPreview.selected.canonicalChoice,
        },
        adminAfter.session
      );
      expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    } finally {
      await restarted.stop();
    }

    // Because live 'members and invitations' was unreadable, staging allocated a fresh membership_id
    // rather than reviving the old stay identity for outside Channel keys or Vault shares.
    const restoredDbPath = workspaceGenerationPath(
      workspaceLiveDir(dataRoot, workspaceId),
      workspaceId,
      2
    );
    const restoredDb = new Database(restoredDbPath, { readonly: true });
    try {
      const row = restoredDb
        .prepare(
          'SELECT membership_id FROM workspace_members WHERE workspace_id = ? AND user_id = ?'
        )
        .get(workspaceId, member.userId) as { membership_id: string };
      expect(row.membership_id).toBeTruthy();
      expect(row.membership_id).not.toBe(originalMemberStayId);
    } finally {
      restoredDb.close();
    }
  }, 120_000);
});
