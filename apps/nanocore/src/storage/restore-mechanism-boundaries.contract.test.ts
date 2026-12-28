// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  createOpenKitAccessTokenSecret,
  hashOpenKitAccessTokenSecret,
} from '../auth/access-token.js';
import { gatewayCopy } from '../capability/gateway-copy.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import {
  activateWorkPolicyStatementInTx,
  commitPolicyConsumptionEdgesInTx,
  inspectWorkPolicyStatementHistoryInTx,
  readVerifiedStatementUseCountInTx,
} from '../policy/work-policy-grants.js';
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
import type { StorageWriteTx } from './control-store.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { admitDataRootForBoot } from './db.js';
import {
  coreDbPath,
  readDataRootLayoutMarker,
  serverStoragePath,
  userDbPath,
  workspaceGenerationPath,
  workspaceLiveDir,
} from './fs-layout.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { createRestoredUserDatabase } from './user-database.js';
import { WorkspaceCopy } from './workspace-copy.js';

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
             token_id, token_hash, owner_user_id, scope, schema_version,
             status, issued_at, expires_at, issuer_ref_json, principal_ref_json
           ) VALUES (?, ?, ?, 'workspace', 1, 'active', ?, ?, ?, ?)`
        ).run(
          channelTokenId,
          hashOpenKitAccessTokenSecret(channelTokenSecret),
          owner.userId,
          nowIso,
          expiresAt,
          JSON.stringify({ kind: 'user', id: owner.userId }),
          JSON.stringify({
            kind: 'integration',
            id: channelTokenId,
            channel: { id: 'ch_test_restore', ends: `sha256:${'a'.repeat(64)}` },
          })
        );
        db.prepare('INSERT INTO token_workspaces (token_id, workspace_id) VALUES (?, ?)').run(
          channelTokenId,
          workspaceId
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

  it('preserves later Policy consumption/closures and Gateway call/usage history across whole restore, refuses contradictions and missing tables, and supports --replaces none (S3 §§4.3-4.5)', async () => {
    const team = await seedTeam();
    const { dataRoot, owner, workspaceId } = team;
    const nowIso = '2026-12-28T01:00:00.000Z';
    const wsDbPath = (root: string) =>
      workspaceGenerationPath(workspaceLiveDir(root, workspaceId), workspaceId, 1);

    const wrapTx = (db: Database.Database): StorageWriteTx => ({
      get: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
        db.prepare(sqlText).get(...params) as TRow | undefined,
      all: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
        db.prepare(sqlText).all(...params) as TRow[],
      run: (sqlText: string, ...params: unknown[]) => {
        const info = db.prepare(sqlText).run(...params);
        return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
      },
    });

    const insertDecisionAndAudit = (
      tx: StorageWriteTx,
      decisionId: string,
      auditAt: string
    ): string => {
      const event = prepareAuditEvent({
        workspaceId,
        action: 'capability.admit',
        actor: { kind: 'user', id: owner.userId },
        category: 'system',
        occurredAt: new Date(auditAt),
        now: new Date(auditAt),
        outcome: 'succeeded',
        resource: `workspace:${workspaceId}`,
        severity: 'info',
        summary: `Admitted ${decisionId}`,
      });
      appendAuditEvent(tx, event);
      tx.run(
        `INSERT INTO permission_decisions (
           decision_id, owner_scope, workspace_id, policy_engine_version, policy_snapshot_id,
           subject_summary_json, action, resource_summary_json, context_summary_json,
           result, reason_code, enforcement_point, required_approval_kind, approval_id,
           audit_event_id, created_at, schema_version, mediation_json, consumption_count
         ) VALUES (?, 'workspace', ?, 'openkit-policy-kernel:v1', 'snap-1', ?, 'tool.invoke', ?, ?, 'allow', 'work_grant', 'capability.admit', NULL, NULL, ?, ?, 1, NULL, 1)`,
        decisionId,
        workspaceId,
        JSON.stringify({ kind: 'agent', id: 'worker-1' }),
        JSON.stringify({ kind: 'mcp_tool', id: 'mcp.ext.send' }),
        JSON.stringify({ operation: 'tool.invoke' }),
        event.id,
        auditAt
      );
      return event.id;
    };

    const grantId = allocateEntityId('aud');
    const goalId = allocateEntityId('th');
    const decisionBefore = allocateEntityId('pd');
    const callBefore = allocateEntityId('cap');
    const decisionAfter = allocateEntityId('pd');
    const callAfter = allocateEntityId('cap');
    const usageAfter = allocateEntityId('use');
    let auditAfter = '';

    // Seed pre-backup work grant (maxUses: 2), 1st spend, and 1st capability call.
    {
      const db = new Database(wsDbPath(dataRoot));
      try {
        const tx = wrapTx(db);
        activateWorkPolicyStatementInTx(tx, {
          grantId,
          statementId: 'stmt-send-once',
          statementDigest: `sha256:${'c'.repeat(64)}`,
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: owner.userId },
          responsibleUserId: owner.userId,
          effect: 'allow',
          maxUses: 2,
          membershipId: 'mem-1',
          authorityRevision: 'rev-1',
          createdAt: nowIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.invoke'],
          resources: [{ kind: 'mcp_tool', id: 'mcp.ext.send' }],
        });
        const auditBefore = insertDecisionAndAudit(tx, decisionBefore, nowIso);
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: decisionBefore,
          edges: [
            {
              statementId: 'stmt-send-once',
              statementDigest: `sha256:${'c'.repeat(64)}`,
              grantId,
              limit: 2,
            },
          ],
          nowMs: Date.parse(nowIso),
          auditEventId: auditBefore,
        });
        tx.run(
          `INSERT INTO capability_calls (
             call_id, workspace_id, thread_id, turn_id, item_id, agent_id, launch_id,
             family, operation, capability_id, provider_ref, service_ref, status, error_code,
             redaction_class, request_id, started_at, completed_at, source_ids_json, extensions_json,
             schema_version
           ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 'mcp', 'tools/call', 'mcp.ext.send', NULL, 'ext', 'succeeded', NULL, 'metadata-only', ?, ?, ?, '[]', '{}', 1)`,
          callBefore,
          workspaceId,
          randomUUID(),
          nowIso,
          nowIso
        );
        const beforeBackup = inspectWorkPolicyStatementHistoryInTx(tx, grantId);
        expect(beforeBackup?.useCount).toBe(1);
        expect(beforeBackup?.closure).toBeNull();
        expect(
          db.prepare('SELECT grant_id FROM scoped_policy_grants WHERE grant_id = ?').get(grantId)
        ).toEqual({ grant_id: grantId });
      } finally {
        db.close();
      }
    }

    // Seal a cold backup at use_no = 1 (grant still open).
    const backupId = allocateEntityId('drb');
    const sourceBackupRoot = join(await fixtureRoot(), 's3-history-backup');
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

    // Advance the live deployment after backup: 2nd spend closes grantId, plus later capability call & usage.
    const liveAfterRoot = await copyRoot(dataRoot);
    const laterIso = '2026-12-28T02:00:00.000Z';
    {
      const db = new Database(wsDbPath(liveAfterRoot));
      try {
        const tx = wrapTx(db);
        auditAfter = insertDecisionAndAudit(tx, decisionAfter, laterIso);
        const edges = commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: decisionAfter,
          edges: [
            {
              statementId: 'stmt-send-once',
              statementDigest: `sha256:${'c'.repeat(64)}`,
              grantId,
              limit: 2,
            },
          ],
          nowMs: Date.parse(laterIso),
          auditEventId: auditAfter,
        });
        expect(edges[0]?.useNo).toBe(2);
        expect(edges[0]?.exhaustedGrantId).toBe(grantId);
        tx.run(
          `INSERT INTO capability_calls (
             call_id, workspace_id, thread_id, turn_id, item_id, agent_id, launch_id,
             family, operation, capability_id, provider_ref, service_ref, status, error_code,
             redaction_class, request_id, started_at, completed_at, source_ids_json, extensions_json,
             schema_version
           ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 'mcp', 'tools/call', 'mcp.ext.send', NULL, 'ext', 'succeeded', NULL, 'metadata-only', ?, ?, ?, '[]', '{}', 1)`,
          callAfter,
          workspaceId,
          randomUUID(),
          laterIso,
          laterIso
        );
        tx.run(
          `INSERT INTO usage_records (
             usage_id, workspace_id, thread_id, turn_id, item_id, capability_call_id,
             request_id, agent_id, launch_id, source_ids_json, category, unit, quantity,
             model_id, provider_ref, source, recorded_at, responsible_user_id, schema_version
           ) VALUES (?, ?, NULL, NULL, NULL, ?, ?, NULL, NULL, '[]', 'tool', 'tool_calls', 1, NULL, NULL, 'mcp', ?, ?, 1)`,
          usageAfter,
          workspaceId,
          callAfter,
          randomUUID(),
          laterIso,
          owner.userId
        );
      } finally {
        db.close();
      }
    }

    // 1. Replacement restore carries forward use_no=2, keeps grantId closed, and retains later decision/audit/call/usage.
    const replacedTarget = await copyRoot(liveAfterRoot);
    const replacedRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      replacedTarget
    );
    expect(replacedRun.code, replacedRun.output).toBe(0);
    {
      const db = new Database(wsDbPath(replacedTarget), { readonly: true });
      try {
        const tx = wrapTx(db);
        const history = inspectWorkPolicyStatementHistoryInTx(tx, grantId);
        expect(history?.useCount).toBe(2);
        expect(history?.closure?.cause).toBe('uses_exhausted');
        expect(
          db.prepare('SELECT 1 FROM scoped_policy_grants WHERE grant_id = ?').get(grantId)
        ).toBeUndefined();
        expect(
          db
            .prepare('SELECT decision_id FROM permission_decisions WHERE decision_id = ?')
            .get(decisionAfter)
        ).toEqual({ decision_id: decisionAfter });
        expect(
          db
            .prepare('SELECT audit_event_id FROM audit_events WHERE audit_event_id = ?')
            .get(auditAfter)
        ).toEqual({ audit_event_id: auditAfter });
        expect(
          db.prepare('SELECT call_id FROM capability_calls WHERE call_id = ?').get(callAfter)
        ).toEqual({ call_id: callAfter });
        expect(
          db.prepare('SELECT usage_id FROM usage_records WHERE usage_id = ?').get(usageAfter)
        ).toEqual({ usage_id: usageAfter });
      } finally {
        db.close();
      }
    }

    // 2. Contradictory overlapping capability call in replaced history refuses restore before publication.
    const conflictTarget = await copyRoot(liveAfterRoot);
    {
      const db = new Database(wsDbPath(conflictTarget));
      try {
        db.prepare(
          "UPDATE capability_calls SET capability_id = 'mcp.other.tool' WHERE call_id = ?"
        ).run(callBefore);
      } finally {
        db.close();
      }
    }
    const conflictRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      conflictTarget
    );
    expect(conflictRun.code).not.toBe(0);
    expect(conflictRun.output).toContain('contradicts');

    // 3. Missing deciding table (capability_calls) in replaced Workspace DB refuses naming workspace:<wsId>.
    const missingTableTarget = await copyRoot(liveAfterRoot);
    {
      const db = new Database(wsDbPath(missingTableTarget));
      try {
        db.pragma('foreign_keys = OFF');
        db.exec('DROP TABLE capability_calls');
      } finally {
        db.close();
      }
    }
    const missingTableRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      missingTableTarget
    );
    expect(missingTableRun.code).not.toBe(0);
    expect(missingTableRun.output).toContain(`workspace:${workspaceId}`);
    expect(missingTableRun.output).toContain('required table capability_calls is missing');

    // 4. --replaces none restores cleanly while closing captured live work allow grants with
    //    authority_lost and a linked system Audit because replaced continuity is unknown.
    const noneTarget = join(await fixtureRoot(), 's3-none-target');
    const noneRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      noneTarget,
      '--replaces',
      'none'
    );
    expect(noneRun.code, noneRun.output).toBe(0);
    {
      const db = new Database(wsDbPath(noneTarget), { readonly: true });
      try {
        const history = inspectWorkPolicyStatementHistoryInTx(wrapTx(db), grantId);
        expect(history?.useCount).toBe(1);
        expect(history?.closure).toMatchObject({
          grantId,
          cause: 'authority_lost',
          actorKind: 'system',
          actorId: 'openkit-restore',
          responsibleUserId: null,
        });
        const closureAuditId = history?.closure?.auditEventId;
        expect(closureAuditId).toBeTruthy();
        const closureAuditRow = db
          .prepare('SELECT * FROM audit_events WHERE audit_event_id = ?')
          .get(closureAuditId) as Record<string, unknown> | undefined;
        expect(closureAuditRow).toBeDefined();
        expect(readAuditEventRowV1(closureAuditRow!)).toMatchObject({
          id: closureAuditId,
          category: 'system',
          action: 'policy.work-grant.restore-close',
          actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null },
          workspaceId,
          resource: `workspace:${workspaceId}`,
          outcome: 'succeeded',
          permissionDecisionId: null,
        });
        expect(
          db.prepare('SELECT 1 FROM scoped_policy_grants WHERE grant_id = ?').get(grantId)
        ).toBeUndefined();
        expect(
          db.prepare('SELECT call_id FROM capability_calls WHERE call_id = ?').get(callBefore)
        ).toEqual({ call_id: callBefore });
      } finally {
        db.close();
      }
    }
  }, 120_000);

  it('carries ordered call_route_entries across scoped and whole restore and preserves Core (0014) and User (0009) deciding histories while refusing contradictions (S3 §§4.3-4.5)', async () => {
    const wrapTx = (db: Database.Database): StorageWriteTx => ({
      get: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
        db.prepare(sqlText).get(...params) as TRow | undefined,
      all: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
        db.prepare(sqlText).all(...params) as TRow[],
      run: (sqlText: string, ...params: unknown[]) => {
        const info = db.prepare(sqlText).run(...params);
        return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
      },
    });

    // Part A: Scoped Workspace restore via gatewayCopy preserves ordered call_route_entries and refuses route contradictions.
    {
      const backupDb = new Database(':memory:');
      const liveDb = new Database(':memory:');
      try {
        applyNativeScopeMigrations(backupDb, 'workspace');
        applyNativeScopeMigrations(liveDb, 'workspace');
        const wsId = allocateEntityId('ws');
        const userId = allocateEntityId('usr');
        const call1 = allocateEntityId('cap');
        const call2 = allocateEntityId('cap');
        const now = '2026-12-28T03:00:00.000Z';
        for (const db of [backupDb, liveDb]) {
          db.prepare(
            `INSERT INTO capability_calls (
               call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
               status, redaction_class, request_id, started_at, completed_at, source_ids_json,
               extensions_json, schema_version, policy_snapshot_id
             ) VALUES (?, ?, 'llm', 'responses.create', 'model.core', 'prof_primary', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, 'snap_1')`
          ).run(call1, wsId, randomUUID(), now, now);
          db.prepare(
            `INSERT INTO call_route_entries (call_id, ordinal, kind, route_member_id, outcome, source_ref)
             VALUES (?, 0, 'attempt', 'member_primary', 'succeeded', 'prof_primary')`
          ).run(call1);
        }
        liveDb
          .prepare(
            `INSERT INTO capability_calls (
               call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
               status, redaction_class, request_id, started_at, completed_at, source_ids_json,
               extensions_json, schema_version, policy_snapshot_id
             ) VALUES (?, ?, 'llm', 'responses.create', 'model.core', 'prof_fallback', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, 'snap_1')`
          )
          .run(call2, wsId, randomUUID(), now, now);
        liveDb
          .prepare(
            `INSERT INTO call_route_entries (call_id, ordinal, kind, route_member_id, outcome, source_ref)
             VALUES (?, 0, 'unavailable', 'member_primary', 'rate_limited', 'prof_primary'),
                    (?, 1, 'attempt', 'member_fallback', 'succeeded', 'prof_fallback')`
          )
          .run(call2, call2);

        const runScopedRestore = () =>
          gatewayCopy[0]!.restore!({
            copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), wrapTx(backupDb), true),
            replaced: { tx: wrapTx(liveDb), root: '/tmp/fake-live', isReadable: () => true },
            liveRoot: '/tmp/fake-live',
            channelsBlocked: false,
            ownerUserId: userId,
            now,
            targetGeneration: '1', // First standalone in-memory generation.
            restoredBy: { userId, requestId: randomUUID() },
            interruptedTurnIds: [],
          });

        runScopedRestore();
        expect(
          backupDb
            .prepare(
              'SELECT ordinal, kind, route_member_id, outcome, source_ref FROM call_route_entries WHERE call_id = ? ORDER BY ordinal ASC'
            )
            .all(call2)
        ).toEqual([
          {
            ordinal: 0,
            kind: 'unavailable',
            route_member_id: 'member_primary',
            outcome: 'rate_limited',
            source_ref: 'prof_primary',
          },
          {
            ordinal: 1,
            kind: 'attempt',
            route_member_id: 'member_fallback',
            outcome: 'succeeded',
            source_ref: 'prof_fallback',
          },
        ]);

        // Contradictory overlapping route entry on a settled call refuses restore.
        liveDb
          .prepare(
            "UPDATE call_route_entries SET route_member_id = 'member_tampered' WHERE call_id = ? AND ordinal = 0"
          )
          .run(call1);
        expect(runScopedRestore).toThrow(/call_route_entries.*contradicts/);
      } finally {
        backupDb.close();
        liveDb.close();
      }
    }

    // Part B: Whole-deployment restore preserves Core (0014: standing uses + server calls + routes + usage)
    // and User (0009: existing + post-backup user.sqlite decisions, uses, and closures).
    const team = await seedTeam();
    const { dataRoot, owner, member, workspaceId } = team;
    const beforeIso = '2026-12-28T04:00:00.000Z';
    const afterIso = '2026-12-28T05:00:00.000Z';
    const standingDigest = `sha256:${'d'.repeat(64)}`;
    const userStandingDigest = `sha256:${'e'.repeat(64)}`;

    const coreDecisionBefore = allocateEntityId('pd');
    const coreDecisionAfter = allocateEntityId('pd');
    const coreCallBefore = allocateEntityId('cap');
    const coreCallAfter = allocateEntityId('cap');
    const coreUsageAfter = allocateEntityId('use');

    const ownerDecisionBefore = allocateEntityId('pd');
    const ownerDecisionAfter = allocateEntityId('pd');
    const ownerGrantId = allocateEntityId('aud');
    const ownerGoalId = allocateEntityId('th');
    const memberDecisionAfter = allocateEntityId('pd');

    const insertDecisionWithAudit = (
      tx: StorageWriteTx,
      ownerScope: 'server' | 'user',
      decisionId: string,
      actorId: string,
      occurredAt: string
    ): string => {
      const event = prepareAuditEvent({
        workspaceId: null,
        action: 'capability.admit',
        actor: { kind: 'user', id: actorId },
        category: 'system',
        occurredAt: new Date(occurredAt),
        now: new Date(occurredAt),
        outcome: 'succeeded',
        resource: ownerScope === 'server' ? 'server:gateway' : `user:${actorId}`,
        severity: 'info',
        summary: `Admitted ${decisionId}`,
      });
      appendAuditEvent(tx, event);
      tx.run(
        `INSERT INTO permission_decisions (
           decision_id, owner_scope, workspace_id, policy_engine_version, policy_snapshot_id,
           subject_summary_json, action, resource_summary_json, context_summary_json,
           result, reason_code, enforcement_point, required_approval_kind, approval_id,
           audit_event_id, created_at, schema_version, mediation_json, consumption_count
         ) VALUES (?, ?, NULL, 'openkit-policy-kernel:v1', 'snap-1', ?, 'model.call', ?, ?, 'allow', 'standing_rule', 'capability.admit', NULL, NULL, ?, ?, 1, NULL, 1)`,
        decisionId,
        ownerScope,
        JSON.stringify({ kind: 'user', id: actorId }),
        JSON.stringify({ kind: 'container', id: ownerScope }),
        JSON.stringify({ operation: 'model.call' }),
        event.id,
        occurredAt
      );
      return event.id;
    };

    // Seed pre-backup Core (C) standing use #1 + server call #1 + route entry 0.
    {
      const coreDb = new Database(coreDbPath(dataRoot));
      try {
        const tx = wrapTx(coreDb);
        const coreAuditBefore = insertDecisionWithAudit(
          tx,
          'server',
          coreDecisionBefore,
          owner.userId,
          beforeIso
        );
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: coreDecisionBefore,
          edges: [
            {
              statementId: 'server-standing-limit',
              statementDigest: standingDigest,
              grantId: null,
              limit: 2,
            },
          ],
          nowMs: Date.parse(beforeIso),
          auditEventId: coreAuditBefore,
        });
        tx.run(
          `INSERT INTO capability_calls (
             call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
             status, redaction_class, request_id, started_at, completed_at, source_ids_json,
             extensions_json, schema_version, policy_snapshot_id
           ) VALUES (?, NULL, 'llm', 'responses.create', 'model.core', 'prof_a', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, 'snap-1')`,
          coreCallBefore,
          randomUUID(),
          beforeIso,
          beforeIso
        );
        tx.run(
          `INSERT INTO call_route_entries (call_id, ordinal, kind, route_member_id, outcome, source_ref)
           VALUES (?, 0, 'attempt', 'route_a', 'succeeded', 'prof_a')`,
          coreCallBefore
        );
      } finally {
        coreDb.close();
      }
    }

    // Seed pre-backup owner User DB (U) with standing use #1 + active work grant (maxUses: 2).
    createRestoredUserDatabase(dataRoot, owner.userId);
    {
      const ownerDb = new Database(userDbPath(dataRoot, owner.userId));
      try {
        const tx = wrapTx(ownerDb);
        activateWorkPolicyStatementInTx(tx, {
          grantId: ownerGrantId,
          statementId: 'user-vault-once',
          statementDigest: userStandingDigest,
          anchorKind: 'goal',
          anchorId: ownerGoalId,
          author: { kind: 'user', id: owner.userId },
          responsibleUserId: owner.userId,
          effect: 'allow',
          maxUses: 2,
          membershipId: 'user-stay-1',
          authorityRevision: 'rev-1',
          createdAt: beforeIso,
          subjects: [{ kind: 'user', id: owner.userId }],
          actions: ['vault.use'],
          resources: [{ kind: 'user', id: owner.userId }],
        });
        const ownerAuditBefore = insertDecisionWithAudit(
          tx,
          'user',
          ownerDecisionBefore,
          owner.userId,
          beforeIso
        );
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: ownerDecisionBefore,
          edges: [
            {
              statementId: 'user-vault-once',
              statementDigest: userStandingDigest,
              grantId: ownerGrantId,
              limit: 2,
            },
          ],
          nowMs: Date.parse(beforeIso),
          auditEventId: ownerAuditBefore,
        });
      } finally {
        ownerDb.close();
      }
    }

    // Seal cold backup before post-capture Core & User activity (member has NO user.sqlite yet).
    const backupId = allocateEntityId('drb');
    const sourceBackupRoot = join(await fixtureRoot(), 'core-user-history-backup');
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
      startedAt: beforeIso,
    });

    // Advance live deployment after backup: Core use #2 + server call #2 (with 2 route entries) + usage;
    // owner User DB use #2 (closes grant); member User DB newly created with standing use #1.
    const liveAfterRoot = await copyRoot(dataRoot);
    {
      const coreDb = new Database(coreDbPath(liveAfterRoot));
      try {
        const tx = wrapTx(coreDb);
        const coreAuditAfter = insertDecisionWithAudit(
          tx,
          'server',
          coreDecisionAfter,
          owner.userId,
          afterIso
        );
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: coreDecisionAfter,
          edges: [
            {
              statementId: 'server-standing-limit',
              statementDigest: standingDigest,
              grantId: null,
              limit: 2,
            },
          ],
          nowMs: Date.parse(afterIso),
          auditEventId: coreAuditAfter,
        });
        tx.run(
          `INSERT INTO capability_calls (
             call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
             status, redaction_class, request_id, started_at, completed_at, source_ids_json,
             extensions_json, schema_version, admission_decision_id
           ) VALUES (?, NULL, 'llm', 'responses.create', 'model.core', 'prof_b', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, ?)`,
          coreCallAfter,
          randomUUID(),
          afterIso,
          afterIso,
          coreDecisionAfter
        );
        tx.run(
          `INSERT INTO call_route_entries (call_id, ordinal, kind, route_member_id, outcome, source_ref)
           VALUES (?, 0, 'unavailable', 'route_a', 'timeout', 'prof_a'),
                  (?, 1, 'attempt', 'route_b', 'succeeded', 'prof_b')`,
          coreCallAfter,
          coreCallAfter
        );
        tx.run(
          `INSERT INTO usage_records (
             usage_id, workspace_id, capability_call_id, request_id, source_ids_json,
             category, unit, quantity, model_id, provider_ref, source, recorded_at,
             responsible_user_id, schema_version
           ) VALUES (?, NULL, ?, ?, '[]', 'llm', 'tokens', 42, 'model.core', 'prof_b', 'gateway', ?, ?, 1)`,
          coreUsageAfter,
          coreCallAfter,
          randomUUID(),
          afterIso,
          owner.userId
        );
      } finally {
        coreDb.close();
      }
    }
    {
      const ownerDb = new Database(userDbPath(liveAfterRoot, owner.userId));
      try {
        const tx = wrapTx(ownerDb);
        const ownerAuditAfter = insertDecisionWithAudit(
          tx,
          'user',
          ownerDecisionAfter,
          owner.userId,
          afterIso
        );
        const edges = commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: ownerDecisionAfter,
          edges: [
            {
              statementId: 'user-vault-once',
              statementDigest: userStandingDigest,
              grantId: ownerGrantId,
              limit: 2,
            },
          ],
          nowMs: Date.parse(afterIso),
          auditEventId: ownerAuditAfter,
        });
        expect(edges[0]?.useNo).toBe(2);
        expect(edges[0]?.exhaustedGrantId).toBe(ownerGrantId);
      } finally {
        ownerDb.close();
      }
    }
    createRestoredUserDatabase(liveAfterRoot, member.userId);
    {
      const memberDb = new Database(userDbPath(liveAfterRoot, member.userId));
      try {
        const tx = wrapTx(memberDb);
        const memberAuditAfter = insertDecisionWithAudit(
          tx,
          'user',
          memberDecisionAfter,
          member.userId,
          afterIso
        );
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: memberDecisionAfter,
          edges: [
            {
              statementId: 'member-vault-standing',
              statementDigest: userStandingDigest,
              grantId: null,
              limit: 1,
            },
          ],
          nowMs: Date.parse(afterIso),
          auditEventId: memberAuditAfter,
        });
      } finally {
        memberDb.close();
      }
    }

    // 1. Replacement whole restore carries Core standing uses, server calls, ordered routes, usage,
    //    existing User closure/consumption, and post-backup-created User deciding history!
    const restoredTarget = await copyRoot(liveAfterRoot);
    const restoredRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      restoredTarget
    );
    expect(restoredRun.code, restoredRun.output).toBe(0);
    {
      const coreDb = new Database(coreDbPath(restoredTarget), { readonly: true });
      try {
        expect(
          readVerifiedStatementUseCountInTx(wrapTx(coreDb), {
            kind: 'standing',
            statementId: 'server-standing-limit',
            statementDigest: standingDigest,
          })
        ).toBe(2);
        expect(
          coreDb
            .prepare(
              'SELECT call_id, admission_decision_id FROM capability_calls WHERE call_id = ?'
            )
            .get(coreCallAfter)
        ).toEqual({ call_id: coreCallAfter, admission_decision_id: coreDecisionAfter });
        expect(
          coreDb
            .prepare(
              'SELECT ordinal, kind, route_member_id, outcome, source_ref FROM call_route_entries WHERE call_id = ? ORDER BY ordinal ASC'
            )
            .all(coreCallAfter)
        ).toEqual([
          {
            ordinal: 0,
            kind: 'unavailable',
            route_member_id: 'route_a',
            outcome: 'timeout',
            source_ref: 'prof_a',
          },
          {
            ordinal: 1,
            kind: 'attempt',
            route_member_id: 'route_b',
            outcome: 'succeeded',
            source_ref: 'prof_b',
          },
        ]);
        expect(
          coreDb
            .prepare('SELECT usage_id, quantity FROM usage_records WHERE usage_id = ?')
            .get(coreUsageAfter)
        ).toEqual({ usage_id: coreUsageAfter, quantity: 42 });
      } finally {
        coreDb.close();
      }
      const ownerDb = new Database(userDbPath(restoredTarget, owner.userId), { readonly: true });
      try {
        const history = inspectWorkPolicyStatementHistoryInTx(wrapTx(ownerDb), ownerGrantId);
        expect(history?.useCount).toBe(2);
        expect(history?.closure?.cause).toBe('uses_exhausted');
        expect(
          ownerDb.prepare('SELECT 1 FROM scoped_policy_grants WHERE grant_id = ?').get(ownerGrantId)
        ).toBeUndefined();
      } finally {
        ownerDb.close();
      }
      const memberDb = new Database(userDbPath(restoredTarget, member.userId), { readonly: true });
      try {
        expect(
          readVerifiedStatementUseCountInTx(wrapTx(memberDb), {
            kind: 'standing',
            statementId: 'member-vault-standing',
            statementDigest: userStandingDigest,
          })
        ).toBe(1);
      } finally {
        memberDb.close();
      }
    }

    // 2. Contradictory Core call_route_entries refuses whole restore before publication.
    const routeConflictTarget = await copyRoot(liveAfterRoot);
    {
      const coreDb = new Database(coreDbPath(routeConflictTarget));
      try {
        coreDb
          .prepare(
            "UPDATE call_route_entries SET route_member_id = 'route_tampered' WHERE call_id = ? AND ordinal = 0"
          )
          .run(coreCallBefore);
      } finally {
        coreDb.close();
      }
    }
    const routeConflictRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      routeConflictTarget
    );
    expect(routeConflictRun.code).not.toBe(0);
    expect(routeConflictRun.output).toContain('call_route_entries');

    // 3. Damaged replaced User DB refuses naming user:<ownerId> and succeeds only with explicit acceptance.
    const damagedUserTarget = await copyRoot(liveAfterRoot);
    writeFileSync(userDbPath(damagedUserTarget, owner.userId), 'corrupt user db', 'utf8');
    const refusedUserRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      damagedUserTarget
    );
    expect(refusedUserRun.code).not.toBe(0);
    expect(refusedUserRun.output).toContain(`user:${owner.userId}`);
    const acceptedUserRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      damagedUserTarget,
      '--allow-backup-access-for',
      `user:${owner.userId}`
    );
    expect(acceptedUserRun.code, acceptedUserRun.output).toBe(0);

    // 4. --replaces none restores cleanly on Core 0014 + User 0009 while verifying backup integrity.
    const noneTarget = join(await fixtureRoot(), 'core-user-none-target');
    const noneRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(sourceBackupRoot),
      '--data-root',
      noneTarget,
      '--replaces',
      'none'
    );
    expect(noneRun.code, noneRun.output).toBe(0);
    {
      const coreDb = new Database(coreDbPath(noneTarget), { readonly: true });
      try {
        expect(
          readVerifiedStatementUseCountInTx(wrapTx(coreDb), {
            kind: 'standing',
            statementId: 'server-standing-limit',
            statementDigest: standingDigest,
          })
        ).toBe(1);
      } finally {
        coreDb.close();
      }
      const ownerDb = new Database(userDbPath(noneTarget, owner.userId), { readonly: true });
      try {
        expect(inspectWorkPolicyStatementHistoryInTx(wrapTx(ownerDb), ownerGrantId)?.useCount).toBe(
          1
        );
      } finally {
        ownerDb.close();
      }
      expect(existsSync(userDbPath(noneTarget, member.userId))).toBe(false);
    }

    // Sanity: Workspace DB remains intact.
    expect(
      existsSync(
        workspaceGenerationPath(workspaceLiveDir(restoredTarget, workspaceId), workspaceId, 1)
      )
    ).toBe(true);
  }, 120_000);
});
