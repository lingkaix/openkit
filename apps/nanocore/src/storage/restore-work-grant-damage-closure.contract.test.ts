import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  gatewayCopy,
  type WorkspaceRestoreWithGatewayNarrowing,
} from '../capability/gateway-copy.js';
import {
  decisions as policyDecisionsCopy,
  type WorkspaceRestoreWithPolicyNarrowing,
} from '../policy/policy-copy.js';
import { copyPermissionDecisionRowInTx } from '../policy/policy-storage.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import {
  activateWorkPolicyStatementInTx,
  commitPolicyConsumptionEdgesInTx,
  endWorkGrantsForOwnerInTx,
  inspectWorkPolicyStatementHistoryInTx,
  listCapturedLiveWorkAllowGrantIdsInTx,
  readApplicableWorkGrantsInTx,
  readVerifiedStatementUseCountInTx,
  restorePolicyHistoryInTx,
  type UnknownPolicyContinuityRestoreInput,
  type WorkAuthorityContinuityCheck,
} from '../policy/work-policy-grants.js';
import type { StorageWriteTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';
import { WorkspaceCopy } from './workspace-copy.js';

const cleanupDirs: string[] = [];

afterAll(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function wrapTx(db: Database.Database): StorageWriteTx {
  return {
    get: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => {
      const info = db.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
}

function openMigratedDb(
  scope: 'core' | 'workspace' | 'user',
  workspaceId?: string
): {
  readonly dbPath: string;
  readonly db: Database.Database;
  readonly tx: StorageWriteTx;
} {
  const dir = mkdtempSync(join(tmpdir(), `openkit-damage-closure-${scope}-`));
  cleanupDirs.push(dir);
  const dbPath = join(dir, `${scope}.sqlite`);
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, scope);
  if (scope === 'workspace' && workspaceId) {
    db.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`
    ).run(workspaceId, JSON.stringify({ id: workspaceId }));
  }
  return { dbPath, db, tx: wrapTx(db) };
}

function insertAudit(
  tx: StorageWriteTx,
  input: {
    readonly id?: string;
    readonly workspaceId?: string | null;
    readonly action: string;
    readonly resource: string;
    readonly summary: string;
    readonly actorId: string;
    readonly occurredAt: string;
    readonly permissionDecisionId?: string | null;
  }
): string {
  const event = prepareAuditEvent({
    auditEventId: input.id ?? allocateEntityId('aud'),
    workspaceId: input.workspaceId ?? null,
    action: input.action,
    actor: { kind: 'user', id: input.actorId },
    category: 'system',
    occurredAt: new Date(input.occurredAt),
    now: new Date(input.occurredAt),
    outcome: 'succeeded',
    resource: input.resource,
    severity: 'info',
    summary: input.summary,
    permissionDecisionId: input.permissionDecisionId ?? null,
  });
  appendAuditEvent(tx, event);
  return event.id;
}

function insertDecision(
  tx: StorageWriteTx,
  input: {
    readonly decisionId: string;
    readonly ownerScope: 'server' | 'workspace' | 'user';
    readonly workspaceId: string | null;
    readonly actorId: string;
    readonly action: string;
    readonly auditEventId: string | null;
    readonly createdAt: string;
    readonly consumptionCount: number;
  }
): void {
  tx.run(
    `INSERT INTO permission_decisions (
       decision_id, owner_scope, workspace_id, policy_engine_version, policy_snapshot_id,
       subject_summary_json, action, resource_summary_json, context_summary_json,
       result, reason_code, enforcement_point, required_approval_kind, approval_id,
       audit_event_id, created_at, schema_version, mediation_json, consumption_count
     ) VALUES (?, ?, ?, 'openkit-policy-kernel:v1', 'snap-1', ?, ?, ?, ?, 'allow', 'standing_rule', 'capability.admit', NULL, NULL, ?, ?, 1, NULL, ?)`,
    input.decisionId,
    input.ownerScope,
    input.workspaceId,
    JSON.stringify({ kind: 'user', id: input.actorId }),
    input.action,
    JSON.stringify({ kind: 'container', id: input.workspaceId ?? input.ownerScope }),
    JSON.stringify({ operation: input.action }),
    input.auditEventId,
    input.createdAt,
    input.consumptionCount
  );
}

function insertCapabilityCall(
  tx: StorageWriteTx,
  input: {
    readonly callId: string;
    readonly workspaceId: string;
    readonly requestId: string;
    readonly createdAt: string;
    readonly capabilityId?: string;
    readonly status?: string;
    readonly extensionsJson?: string | null;
  }
): void {
  tx.run(
    `INSERT INTO capability_calls (
       call_id, workspace_id, thread_id, turn_id, item_id, agent_id, launch_id,
       family, operation, capability_id, provider_ref, service_ref, status, error_code,
       redaction_class, request_id, started_at, completed_at, source_ids_json, extensions_json,
       schema_version
     ) VALUES (?, ?, NULL, NULL, NULL, NULL, NULL, 'mcp', 'tools/call', ?, NULL, 'ext', ?, NULL, 'metadata-only', ?, ?, ?, '[]', ?, 1)`,
    input.callId,
    input.workspaceId,
    input.capabilityId ?? 'mcp.ext.write',
    input.status ?? 'succeeded',
    input.requestId,
    input.createdAt,
    input.createdAt,
    input.extensionsJson ?? null
  );
}

const liveContinuity: WorkAuthorityContinuityCheck = {
  hasUninterruptedMembership: () => true,
  hasUninterruptedAuthority: () => true,
  isAnchorOpen: () => true,
};

interface SeededWorkFixture {
  readonly userId: string;
  readonly goalId: string;
  readonly liveAllowSpentOnce: string;
  readonly liveAllowUnused: string;
  readonly liveProhibit: string;
  readonly liveRequireApproval: string;
  readonly alreadyClosedAllow: string;
  readonly priorRevokeAuditId: string;
  readonly spentDecisionId: string;
}

function seedWorkPolicyFixture(
  tx: StorageWriteTx,
  input: {
    readonly ownerScope: 'workspace' | 'user';
    readonly workspaceId: string | null;
    readonly createdAt: string;
    readonly userId?: string;
    readonly goalId?: string;
  }
): SeededWorkFixture {
  const userId = input.userId ?? allocateEntityId('usr');
  const goalId = input.goalId ?? `goal-${randomUUID()}`;
  const membershipId = 'mem-1';
  const authorityRevision = 'rev-1';

  const liveAllowSpentOnce = 'wgr_01_live_allow_spent';
  const liveAllowUnused = 'wgr_02_live_allow_unused';
  const liveProhibit = 'wgr_03_live_prohibit';
  const liveRequireApproval = 'wgr_04_live_require_approval';
  const alreadyClosedAllow = 'wgr_05_already_closed_allow';

  activateWorkPolicyStatementInTx(tx, {
    grantId: liveAllowSpentOnce,
    statementId: 'stmt-allow-1',
    statementDigest: `sha256:${'1'.repeat(64)}`,
    anchorKind: 'goal',
    anchorId: goalId,
    author: { kind: 'user', id: userId },
    responsibleUserId: userId,
    effect: 'allow',
    maxUses: 2,
    membershipId,
    authorityRevision,
    createdAt: input.createdAt,
    subjects: [{ kind: 'user', id: userId }],
    actions: ['mcp.invoke'],
    resources: [{ kind: 'mcp_tool', id: 'ext:write' }],
  });

  activateWorkPolicyStatementInTx(tx, {
    grantId: liveAllowUnused,
    statementId: 'stmt-allow-2',
    statementDigest: `sha256:${'2'.repeat(64)}`,
    anchorKind: 'goal',
    anchorId: goalId,
    author: { kind: 'user', id: userId },
    responsibleUserId: userId,
    effect: 'allow',
    maxUses: 1,
    membershipId,
    authorityRevision,
    createdAt: input.createdAt,
    subjects: [{ kind: 'user', id: userId }],
    actions: ['mcp.invoke'],
    resources: [{ kind: 'mcp_tool', id: 'ext:publish' }],
  });

  activateWorkPolicyStatementInTx(tx, {
    grantId: liveProhibit,
    statementId: 'stmt-prohibit-1',
    statementDigest: `sha256:${'3'.repeat(64)}`,
    anchorKind: 'goal',
    anchorId: goalId,
    author: { kind: 'user', id: userId },
    responsibleUserId: userId,
    effect: 'prohibit',
    membershipId,
    authorityRevision,
    createdAt: input.createdAt,
    subjects: [{ kind: 'user', id: userId }],
    actions: ['mcp.invoke'],
    resources: [{ kind: 'mcp_tool', id: 'ext:delete' }],
  });

  activateWorkPolicyStatementInTx(tx, {
    grantId: liveRequireApproval,
    statementId: 'stmt-approval-1',
    statementDigest: `sha256:${'4'.repeat(64)}`,
    anchorKind: 'goal',
    anchorId: goalId,
    author: { kind: 'user', id: userId },
    responsibleUserId: userId,
    effect: 'require_approval',
    membershipId,
    authorityRevision,
    createdAt: input.createdAt,
    subjects: [{ kind: 'user', id: userId }],
    actions: ['mcp.invoke'],
    resources: [{ kind: 'mcp_tool', id: 'ext:billing' }],
  });

  activateWorkPolicyStatementInTx(tx, {
    grantId: alreadyClosedAllow,
    statementId: 'stmt-allow-closed',
    statementDigest: `sha256:${'5'.repeat(64)}`,
    anchorKind: 'goal',
    anchorId: goalId,
    author: { kind: 'user', id: userId },
    responsibleUserId: userId,
    effect: 'allow',
    maxUses: 1,
    membershipId,
    authorityRevision,
    createdAt: input.createdAt,
    subjects: [{ kind: 'user', id: userId }],
    actions: ['mcp.invoke'],
    resources: [{ kind: 'mcp_tool', id: 'ext:old' }],
  });

  const priorRevokeAuditId = insertAudit(tx, {
    workspaceId: input.workspaceId,
    action: 'policy.work-grant.revoke',
    resource: `grant:${alreadyClosedAllow}`,
    summary: 'Prior human revocation before backup',
    actorId: userId,
    occurredAt: input.createdAt,
  });
  endWorkGrantsForOwnerInTx(tx, {
    anchorKind: 'goal',
    anchorId: goalId,
    grantId: alreadyClosedAllow,
    cause: 'withdrawn',
    effectiveAt: input.createdAt,
    auditEventId: priorRevokeAuditId,
    actor: { kind: 'user', id: userId },
  });

  // Spend 1 of 2 uses on liveAllowSpentOnce before backup so spent consumption must survive.
  const spentDecisionId = allocateEntityId('pd');
  const spentAuditId = insertAudit(tx, {
    workspaceId: input.workspaceId,
    action: 'permission.decision',
    resource: input.workspaceId ? `workspace:${input.workspaceId}` : 'user:policy',
    summary: 'Captured work grant use #1',
    actorId: userId,
    occurredAt: input.createdAt,
    permissionDecisionId: spentDecisionId,
  });
  insertDecision(tx, {
    decisionId: spentDecisionId,
    ownerScope: input.ownerScope,
    workspaceId: input.workspaceId,
    actorId: userId,
    action: 'mcp.invoke',
    auditEventId: spentAuditId,
    createdAt: input.createdAt,
    consumptionCount: 1,
  });
  commitPolicyConsumptionEdgesInTx(tx, {
    decisionId: spentDecisionId,
    auditEventId: spentAuditId,
    nowMs: Date.parse(input.createdAt),
    actor: { kind: 'user', id: userId },
    edges: [
      {
        statementId: 'stmt-allow-1',
        statementDigest: `sha256:${'1'.repeat(64)}`,
        grantId: liveAllowSpentOnce,
        limit: 2,
      },
    ],
  });

  return {
    userId,
    goalId,
    liveAllowSpentOnce,
    liveAllowUnused,
    liveProhibit,
    liveRequireApproval,
    alreadyClosedAllow,
    priorRevokeAuditId,
    spentDecisionId,
  };
}

describe('Restore accepted-damage narrowing and work-grant closure (A-FLT-64, A-VLT-30, S3 §4.5, 9000/9003/dcd83e52)', () => {
  it('U1 + U6: scoped partial Policy damage refuses without matching unblocked plan, closes live work allows with system Audit and zero invented decisions, preserves restrictions/uses, and stays closed after restart', () => {
    const wsId = allocateEntityId('ws');
    const backup = openMigratedDb('workspace', wsId);
    const replaced = openMigratedDb('workspace', wsId);
    const beforeIso = '2026-12-28T06:00:00.000Z';
    const restoreIso = '2026-12-28T07:00:00.000Z';
    const restoreRequestId = randomUUID();

    try {
      const fx = seedWorkPolicyFixture(backup.tx, {
        ownerScope: 'workspace',
        workspaceId: wsId,
        createdAt: beforeIso,
      });
      const previewAllowIds = listCapturedLiveWorkAllowGrantIdsInTx(backup.tx);
      expect(previewAllowIds).toEqual([fx.liveAllowSpentOnce, fx.liveAllowUnused]);

      const decisionCountBefore = backup.tx.get<{ count: number }>(
        'SELECT count(*) AS count FROM permission_decisions'
      )!.count;

      const makePartialRestore = (
        narrowing?: WorkspaceRestoreWithPolicyNarrowing['policyRestoreNarrowing']
      ): WorkspaceRestoreWithPolicyNarrowing => ({
        copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), backup.tx, true),
        targetGeneration: '1', // First standalone staged generation.
        replaced: {
          tx: replaced.tx,
          root: '/tmp/fake-live',
          isReadable: (family) => family !== policyDecisionsCopy.name,
        },
        liveRoot: '/tmp/fake-live',
        channelsBlocked: false,
        ownerUserId: fx.userId,
        now: restoreIso,
        restoredBy: { userId: fx.userId, requestId: restoreRequestId },
        interruptedTurnIds: [],
        ...(narrowing === undefined ? {} : { policyRestoreNarrowing: narrowing }),
      });

      // Missing optional narrowing plan fails closed (never turns unknown continuity into permission).
      expect(() => policyDecisionsCopy.restore!(makePartialRestore())).toThrow(
        /without a matching Policy narrowing plan/
      );
      // Wrong Workspace in narrowing plan fails closed.
      expect(() =>
        policyDecisionsCopy.restore!(
          makePartialRestore({
            finiteLossWorkspaceIds: [allocateEntityId('ws')],
            blockedCount: 0,
          })
        )
      ).toThrow(/does not cover the restored Workspace/);
      // U6: Non-zero cross-scope blockers refuse before swap.
      expect(() =>
        policyDecisionsCopy.restore!(
          makePartialRestore({
            finiteLossWorkspaceIds: [wsId],
            blockedCount: 1,
          })
        )
      ).toThrow(/cross-scope Policy blockers remain/);
      // Blank system actor ID fails closed.
      expect(() =>
        policyDecisionsCopy.restore!(
          makePartialRestore({
            finiteLossWorkspaceIds: [wsId],
            blockedCount: 0,
            systemActorId: '   ',
          })
        )
      ).toThrow(/valid system actor id/);

      // Matching unblocked narrowing plan succeeds atomically.
      const restore = makePartialRestore({
        finiteLossWorkspaceIds: [wsId],
        blockedCount: 0,
      });
      policyDecisionsCopy.restore!(restore);

      // Exact preview/staging parity.
      expect(restore.closedWorkAllowGrantIds).toEqual(previewAllowIds);
      expect(restore.workAllowClosureAuditEventId).toBeTruthy();

      // Zero invented PermissionDecision rows (9003).
      const decisionCountAfter = backup.tx.get<{ count: number }>(
        'SELECT count(*) AS count FROM permission_decisions'
      )!.count;
      expect(decisionCountAfter).toBe(decisionCountBefore);

      // Mandatory same-transaction system Audit row with original initiator & requestId.
      const closureAuditRow = backup.tx.get<Record<string, unknown>>(
        'SELECT * FROM audit_events WHERE audit_event_id = ?',
        restore.workAllowClosureAuditEventId
      );
      expect(closureAuditRow).toBeDefined();
      const decodedAudit = readAuditEventRowV1(closureAuditRow!);
      expect(decodedAudit.action).toBe('policy.work-grant.restore-close');
      expect(decodedAudit.category).toBe('system');
      expect(decodedAudit.permissionDecisionId).toBeNull();
      expect(decodedAudit.workspaceId).toBe(wsId);
      expect(decodedAudit.requestId).toBe(restoreRequestId);
      expect(decodedAudit.actor).toEqual({
        kind: 'system',
        id: 'openkit-workspace-restore',
        responsibleUserId: fx.userId,
      });

      // Both live allow grants closed with cause = 'authority_lost' and linked to the system Audit.
      for (const grantId of [fx.liveAllowSpentOnce, fx.liveAllowUnused]) {
        const hist = inspectWorkPolicyStatementHistoryInTx(backup.tx, grantId);
        expect(hist?.closure).toEqual({
          grantId,
          auditEventId: restore.workAllowClosureAuditEventId,
          cause: 'authority_lost',
          actorKind: 'system',
          actorId: 'openkit-workspace-restore',
          responsibleUserId: fx.userId,
          effectiveAt: restoreIso,
          recordedAt: restoreIso,
        });
      }

      // Already-closed grant preserves its original withdrawn cause and Audit ID.
      const priorClosed = inspectWorkPolicyStatementHistoryInTx(backup.tx, fx.alreadyClosedAllow);
      expect(priorClosed?.closure?.cause).toBe('withdrawn');
      expect(priorClosed?.closure?.auditEventId).toBe(fx.priorRevokeAuditId);

      // Restrictions stay active and unclosed; spent consumption edge survives.
      expect(inspectWorkPolicyStatementHistoryInTx(backup.tx, fx.liveProhibit)?.closure).toBeNull();
      expect(
        inspectWorkPolicyStatementHistoryInTx(backup.tx, fx.liveRequireApproval)?.closure
      ).toBeNull();
      expect(
        readVerifiedStatementUseCountInTx(backup.tx, {
          kind: 'work',
          grantId: fx.liveAllowSpentOnce,
        })
      ).toBe(1);

      // Staged verifier accepts the resulting DB.
      policyDecisionsCopy.verify!(
        new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), backup.tx, true)
      );

      // Close and reopen SQLite from disk (restart proof) and prove no revived allow use.
      backup.db.close();
      const reopened = new Database(backup.dbPath);
      try {
        reopened.pragma('foreign_keys = ON');
        const reopenTx = wrapTx(reopened);
        const applicable = readApplicableWorkGrantsInTx(reopenTx, {
          anchorChain: [{ kind: 'goal', id: fx.goalId }],
          nowMs: Date.parse(restoreIso) + 1_000,
          continuity: liveContinuity,
        });
        expect(applicable.permits).toEqual([]);
        expect(applicable.restrictions.map((r) => r.grantId).sort()).toEqual([
          fx.liveProhibit,
          fx.liveRequireApproval,
        ]);

        // Direct attempt to spend the closed finite allow grant fails closed after restart.
        const secondDecisionId = allocateEntityId('pd');
        const secondAuditId = insertAudit(reopenTx, {
          workspaceId: wsId,
          action: 'permission.decision',
          resource: `workspace:${wsId}`,
          summary: 'Attempted revived spend after restart',
          actorId: fx.userId,
          occurredAt: restoreIso,
          permissionDecisionId: secondDecisionId,
        });
        insertDecision(reopenTx, {
          decisionId: secondDecisionId,
          ownerScope: 'workspace',
          workspaceId: wsId,
          actorId: fx.userId,
          action: 'mcp.invoke',
          auditEventId: secondAuditId,
          createdAt: restoreIso,
          consumptionCount: 1,
        });
        expect(() =>
          commitPolicyConsumptionEdgesInTx(reopenTx, {
            decisionId: secondDecisionId,
            auditEventId: secondAuditId,
            nowMs: Date.parse(restoreIso) + 1_000,
            actor: { kind: 'user', id: fx.userId },
            edges: [
              {
                statementId: 'stmt-allow-1',
                statementDigest: `sha256:${'1'.repeat(64)}`,
                grantId: fx.liveAllowSpentOnce,
                limit: 2,
              },
            ],
          })
        ).toThrow();
      } finally {
        reopened.close();
      }
    } finally {
      if (backup.db.open) backup.db.close();
      replaced.db.close();
    }
  });

  it('U2 + U6: scoped partial Gateway damage requires matching unblocked Gateway narrowing plan, still verifies staged copy, and leaves readable Policy grants untouched (no broader removal)', () => {
    const wsId = allocateEntityId('ws');
    const backup = openMigratedDb('workspace', wsId);
    const replaced = openMigratedDb('workspace', wsId);
    const beforeIso = '2026-12-28T06:00:00.000Z';
    const restoreIso = '2026-12-28T07:00:00.000Z';
    const userId = allocateEntityId('usr');
    const goalId = `goal-${randomUUID()}`;
    const callsFamily = gatewayCopy[0]!;

    try {
      // Seed identical Policy state in BOTH backup and replaced (Policy is readable!).
      const fxBackup = seedWorkPolicyFixture(backup.tx, {
        ownerScope: 'workspace',
        workspaceId: wsId,
        createdAt: beforeIso,
        userId,
        goalId,
      });
      seedWorkPolicyFixture(replaced.tx, {
        ownerScope: 'workspace',
        workspaceId: wsId,
        createdAt: beforeIso,
        userId,
        goalId,
      });
      // Re-align decision/audit IDs by copying from backup to replaced cleanly (use replaced = backup copy).
      const callId = allocateEntityId('cap');
      insertCapabilityCall(backup.tx, {
        callId,
        workspaceId: wsId,
        requestId: randomUUID(),
        createdAt: beforeIso,
      });

      const makeGatewayRestore = (
        narrowing?: WorkspaceRestoreWithGatewayNarrowing['gatewayRestoreNarrowing']
      ): WorkspaceRestoreWithGatewayNarrowing => ({
        copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), backup.tx, true),
        targetGeneration: '1', // First standalone staged generation.
        replaced: {
          tx: replaced.tx,
          root: '/tmp/fake-live',
          isReadable: (family) => family !== callsFamily.name,
        },
        liveRoot: '/tmp/fake-live',
        channelsBlocked: false,
        ownerUserId: userId,
        now: restoreIso,
        restoredBy: { userId, requestId: randomUUID() },
        interruptedTurnIds: [],
        ...(narrowing === undefined ? {} : { gatewayRestoreNarrowing: narrowing }),
      });

      // Missing optional narrowing plan fails closed.
      expect(() => callsFamily.restore!(makeGatewayRestore())).toThrow(
        /without a matching Gateway narrowing plan/
      );
      // Wrong Workspace refuses.
      expect(() =>
        callsFamily.restore!(
          makeGatewayRestore({
            writeLossWorkspaceIds: [allocateEntityId('ws')],
            blockedCount: 0,
          })
        )
      ).toThrow(/does not cover the restored Workspace/);
      // U6: Non-zero blockers refuse before swap.
      expect(() =>
        callsFamily.restore!(
          makeGatewayRestore({
            writeLossWorkspaceIds: [wsId],
            blockedCount: 2,
          })
        )
      ).toThrow(/cross-scope Policy blockers remain/);

      // Matching Gateway narrowing plan succeeds and keeps captured call + live Policy grants intact.
      callsFamily.restore!(
        makeGatewayRestore({
          writeLossWorkspaceIds: [wsId],
          blockedCount: 0,
        })
      );
      expect(
        backup.tx.get<{ call_id: string }>(
          'SELECT call_id FROM capability_calls WHERE call_id = ?',
          callId
        )?.call_id
      ).toBe(callId);

      // Because Policy was readable (not damaged), live work allows remain live (no broader removal!).
      expect(listCapturedLiveWorkAllowGrantIdsInTx(backup.tx)).toEqual([
        fxBackup.liveAllowSpentOnce,
        fxBackup.liveAllowUnused,
      ]);

      // Corrupted staged Gateway row STILL refuses even with a matching narrowing plan.
      backup.tx.run(
        `UPDATE capability_calls SET extensions_json = '{not-valid-json' WHERE call_id = ?`,
        callId
      );
      expect(() =>
        callsFamily.restore!(
          makeGatewayRestore({
            writeLossWorkspaceIds: [wsId],
            blockedCount: 0,
          })
        )
      ).toThrow();
    } finally {
      backup.db.close();
      replaced.db.close();
    }
  });

  it('U3: whole unreadable replaced Workspace (replaced === null) fails closed without both narrowing plans, rolls back cleanly on mid-transaction failure, and closes live allows across restart', () => {
    const wsId = allocateEntityId('ws');
    const backup = openMigratedDb('workspace', wsId);
    const beforeIso = '2026-12-28T06:00:00.000Z';
    const restoreIso = '2026-12-28T07:00:00.000Z';
    const restoreRequestId = randomUUID();
    const callsFamily = gatewayCopy[0]!;

    try {
      const fx = seedWorkPolicyFixture(backup.tx, {
        ownerScope: 'workspace',
        workspaceId: wsId,
        createdAt: beforeIso,
      });
      const callId = allocateEntityId('cap');
      insertCapabilityCall(backup.tx, {
        callId,
        workspaceId: wsId,
        requestId: randomUUID(),
        createdAt: beforeIso,
      });

      const baseRestore = {
        copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), backup.tx, true),
        targetGeneration: '1', // First standalone staged generation.
        replaced: null,
        liveRoot: '/tmp/fake-live',
        channelsBlocked: false,
        ownerUserId: fx.userId,
        now: restoreIso,
        restoredBy: { userId: fx.userId, requestId: restoreRequestId },
        interruptedTurnIds: [] as string[],
      };

      // Omitting optional narrowing plan MUST refuse even when replaced === null.
      expect(() => policyDecisionsCopy.restore!(baseRestore)).toThrow(
        /without a matching Policy narrowing plan/
      );
      expect(() => callsFamily.restore!(baseRestore)).toThrow(
        /without a matching Gateway narrowing plan/
      );

      // Rollback proof: if Policy closure runs inside a staging transaction that then fails on
      // missing Gateway narrowing, SQLite rollback restores exact pre-restore staged state.
      const rollbackAttempt = backup.db.transaction(() => {
        policyDecisionsCopy.restore!({
          ...baseRestore,
          policyRestoreNarrowing: { finiteLossWorkspaceIds: [wsId], blockedCount: 0 },
        } as WorkspaceRestoreWithPolicyNarrowing);
        callsFamily.restore!(baseRestore);
      });
      expect(() => rollbackAttempt()).toThrow(/without a matching Gateway narrowing plan/);
      expect(listCapturedLiveWorkAllowGrantIdsInTx(backup.tx)).toEqual([
        fx.liveAllowSpentOnce,
        fx.liveAllowUnused,
      ]);
      expect(
        backup.tx.get<{ count: number }>(
          `SELECT count(*) AS count FROM audit_events WHERE action = 'policy.work-grant.restore-close'`
        )?.count
      ).toBe(0);

      // Supplying both matching narrowing plans commits cleanly.
      const fullRestore: WorkspaceRestoreWithPolicyNarrowing &
        WorkspaceRestoreWithGatewayNarrowing = {
        ...baseRestore,
        policyRestoreNarrowing: { finiteLossWorkspaceIds: [wsId], blockedCount: 0 },
        gatewayRestoreNarrowing: { writeLossWorkspaceIds: [wsId], blockedCount: 0 },
      };
      backup.db.transaction(() => {
        policyDecisionsCopy.restore!(fullRestore);
        callsFamily.restore!(fullRestore);
      })();

      expect(fullRestore.closedWorkAllowGrantIds).toEqual([
        fx.liveAllowSpentOnce,
        fx.liveAllowUnused,
      ]);
      expect(fullRestore.workAllowClosureAuditEventId).toBeTruthy();

      // Restart proof from reopened SQLite file.
      backup.db.close();
      const reopened = new Database(backup.dbPath);
      try {
        const reopenTx = wrapTx(reopened);
        const applicable = readApplicableWorkGrantsInTx(reopenTx, {
          anchorChain: [{ kind: 'goal', id: fx.goalId }],
          nowMs: Date.parse(restoreIso) + 1_000,
          continuity: liveContinuity,
        });
        expect(applicable.permits).toEqual([]);
        expect(applicable.restrictions.map((r) => r.grantId).sort()).toEqual([
          fx.liveProhibit,
          fx.liveRequireApproval,
        ]);
      } finally {
        reopened.close();
      }
    } finally {
      if (backup.db.open) backup.db.close();
    }
  });

  it('U4 + U6: whole-root restorePolicyHistoryInTx(copyTx, null, { mode: restore }) fails closed without valid unknownContinuity across C/U/W, closes live allows in U/W, verifies C standing uses, and preserves mode: move', () => {
    const core = openMigratedDb('core');
    const user = openMigratedDb('user');
    const movedUser = openMigratedDb('user');
    const beforeIso = '2026-12-28T06:00:00.000Z';
    const restoreIso = '2026-12-28T07:00:00.000Z';
    const adminId = allocateEntityId('usr');
    const reqId = randomUUID();

    try {
      // Seed Core standing consumption edge (no work tables).
      const coreDecisionId = allocateEntityId('pd');
      const coreAuditId = insertAudit(core.tx, {
        action: 'permission.decision',
        resource: 'server:gateway',
        summary: 'Captured Core standing spend #1',
        actorId: adminId,
        occurredAt: beforeIso,
        permissionDecisionId: coreDecisionId,
      });
      insertDecision(core.tx, {
        decisionId: coreDecisionId,
        ownerScope: 'server',
        workspaceId: null,
        actorId: adminId,
        action: 'mcp.invoke',
        auditEventId: coreAuditId,
        createdAt: beforeIso,
        consumptionCount: 1,
      });
      commitPolicyConsumptionEdgesInTx(core.tx, {
        decisionId: coreDecisionId,
        auditEventId: coreAuditId,
        nowMs: Date.parse(beforeIso),
        actor: { kind: 'user', id: adminId },
        edges: [
          {
            statementId: 'srv-stmt-1',
            statementDigest: `sha256:${'a'.repeat(64)}`,
            grantId: null,
            limit: 3,
          },
        ],
      });

      // Seed User DB work grants.
      const userFx = seedWorkPolicyFixture(user.tx, {
        ownerScope: 'user',
        workspaceId: null,
        createdAt: beforeIso,
      });
      const movedFx = seedWorkPolicyFixture(movedUser.tx, {
        ownerScope: 'user',
        workspaceId: null,
        createdAt: beforeIso,
      });

      // Missing unknownContinuity fails closed on BOTH Core and User DBs.
      expect(() =>
        restorePolicyHistoryInTx(core.tx, null, {
          mode: 'restore',
          copyDecisionRow: copyPermissionDecisionRowInTx,
        })
      ).toThrow();
      expect(() =>
        restorePolicyHistoryInTx(user.tx, null, {
          mode: 'restore',
          copyDecisionRow: copyPermissionDecisionRowInTx,
        })
      ).toThrow();

      // Blocked narrowing plan (U6) or bad cause fails closed.
      const badBlocked = {
        cause: 'authority_lost',
        actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null },
        requestId: reqId,
        now: restoreIso,
        workspaceId: null,
        standingFiniteNarrowing: { planned: true, blockedCount: 1 },
      } as unknown as UnknownPolicyContinuityRestoreInput;
      expect(() =>
        restorePolicyHistoryInTx(user.tx, null, {
          mode: 'restore',
          copyDecisionRow: copyPermissionDecisionRowInTx,
          unknownContinuity: badBlocked,
        })
      ).toThrow();

      // Valid unknownContinuity on Core verifies standing consumption and emits no spurious work Audit.
      const coreResult = restorePolicyHistoryInTx(core.tx, null, {
        mode: 'restore',
        copyDecisionRow: copyPermissionDecisionRowInTx,
        unknownContinuity: {
          cause: 'authority_lost',
          actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null },
          requestId: reqId,
          now: restoreIso,
          workspaceId: null,
          standingFiniteNarrowing: { planned: true, blockedCount: 0 },
        },
      });
      expect(coreResult).toEqual({
        unknownContinuity: true,
        closedAllowGrantIds: [],
        closureAuditEventId: null,
      });
      expect(
        readVerifiedStatementUseCountInTx(core.tx, {
          kind: 'standing',
          statementId: 'srv-stmt-1',
          statementDigest: `sha256:${'a'.repeat(64)}`,
        })
      ).toBe(1);

      // Valid unknownContinuity on User DB closes live allows, writes system Audit, keeps restrictions.
      const userPreview = listCapturedLiveWorkAllowGrantIdsInTx(user.tx);
      const userResult = restorePolicyHistoryInTx(user.tx, null, {
        mode: 'restore',
        copyDecisionRow: copyPermissionDecisionRowInTx,
        unknownContinuity: {
          cause: 'authority_lost',
          actor: { kind: 'system', id: 'openkit-restore', responsibleUserId: null },
          requestId: reqId,
          now: restoreIso,
          workspaceId: null,
          standingFiniteNarrowing: { planned: true, blockedCount: 0 },
        },
      });
      expect(userResult.unknownContinuity).toBe(true);
      expect(userResult.closedAllowGrantIds).toEqual(userPreview);
      expect(userResult.closureAuditEventId).toBeTruthy();

      // Reopen User DB to confirm closure persists across restart.
      user.db.close();
      const reopenedUser = new Database(user.dbPath);
      try {
        const reopenTx = wrapTx(reopenedUser);
        const applicable = readApplicableWorkGrantsInTx(reopenTx, {
          anchorChain: [{ kind: 'goal', id: userFx.goalId }],
          nowMs: Date.parse(restoreIso) + 1_000,
          continuity: liveContinuity,
        });
        expect(applicable.permits).toEqual([]);
        expect(applicable.restrictions.map((r) => r.grantId).sort()).toEqual([
          userFx.liveProhibit,
          userFx.liveRequireApproval,
        ]);
      } finally {
        reopenedUser.close();
      }

      // mode: 'move' continues to drop live allows from scoped_policy_grants without unknownContinuity.
      const moveResult = restorePolicyHistoryInTx(movedUser.tx, null, {
        mode: 'move',
        copyDecisionRow: copyPermissionDecisionRowInTx,
      });
      expect(moveResult).toEqual({
        unknownContinuity: false,
        closedAllowGrantIds: [],
        closureAuditEventId: null,
      });
      expect(listCapturedLiveWorkAllowGrantIdsInTx(movedUser.tx)).toEqual([]);
      expect(
        readApplicableWorkGrantsInTx(movedUser.tx, {
          anchorChain: [{ kind: 'goal', id: movedFx.goalId }],
          nowMs: Date.parse(restoreIso),
          continuity: liveContinuity,
        })
          .restrictions.map((r) => r.grantId)
          .sort()
      ).toEqual([movedFx.liveProhibit, movedFx.liveRequireApproval]);
    } finally {
      core.db.close();
      if (user.db.open) user.db.close();
      movedUser.db.close();
    }
  });

  it('U5: readable replaced Workspace merges strictly without falsely closing readable live allows and preserves contradiction refusals', () => {
    const wsId = allocateEntityId('ws');
    const backup = openMigratedDb('workspace', wsId);
    const replaced = openMigratedDb('workspace', wsId);
    const beforeIso = '2026-12-28T06:00:00.000Z';
    const laterIso = '2026-12-28T06:30:00.000Z';
    const restoreIso = '2026-12-28T07:00:00.000Z';
    const userId = allocateEntityId('usr');
    const goalId = `goal-${randomUUID()}`;
    const callsFamily = gatewayCopy[0]!;

    try {
      // Seed identical baseline (exact same IDs) in both backup and replaced.
      const liveAllowKept = 'wgr_kept_live';
      const liveAllowClosedLater = 'wgr_closed_later';
      const callCaptured = allocateEntityId('cap');
      const callLater = allocateEntityId('cap');
      const callReqId = randomUUID();

      for (const { tx } of [backup, replaced]) {
        activateWorkPolicyStatementInTx(tx, {
          grantId: liveAllowKept,
          statementId: 'stmt-kept',
          statementDigest: `sha256:${'6'.repeat(64)}`,
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'allow',
          maxUses: 2,
          membershipId: 'mem-1',
          authorityRevision: 'rev-1',
          createdAt: beforeIso,
          subjects: [{ kind: 'user', id: userId }],
          actions: ['mcp.invoke'],
          resources: [{ kind: 'mcp_tool', id: 'ext:read' }],
        });
        activateWorkPolicyStatementInTx(tx, {
          grantId: liveAllowClosedLater,
          statementId: 'stmt-closed-later',
          statementDigest: `sha256:${'7'.repeat(64)}`,
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'allow',
          maxUses: 1,
          membershipId: 'mem-1',
          authorityRevision: 'rev-1',
          createdAt: beforeIso,
          subjects: [{ kind: 'user', id: userId }],
          actions: ['mcp.invoke'],
          resources: [{ kind: 'mcp_tool', id: 'ext:write' }],
        });
        insertCapabilityCall(tx, {
          callId: callCaptured,
          workspaceId: wsId,
          requestId: callReqId,
          createdAt: beforeIso,
        });
      }

      // After backup, replaced closes liveAllowClosedLater and records a later Gateway call.
      const laterClosureAuditId = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'policy.work-grant.revoke',
        resource: `grant:${liveAllowClosedLater}`,
        summary: 'Revoked after backup on live Workspace',
        actorId: userId,
        occurredAt: laterIso,
      });
      endWorkGrantsForOwnerInTx(replaced.tx, {
        anchorKind: 'goal',
        anchorId: goalId,
        grantId: liveAllowClosedLater,
        cause: 'withdrawn',
        effectiveAt: laterIso,
        auditEventId: laterClosureAuditId,
        actor: { kind: 'user', id: userId },
      });
      insertCapabilityCall(replaced.tx, {
        callId: callLater,
        workspaceId: wsId,
        requestId: randomUUID(),
        createdAt: laterIso,
      });

      // Even if narrowing plans were passed alongside readable replaced history, readable merge runs
      // and discards zero readable deciding facts.
      const readableRestore: WorkspaceRestoreWithPolicyNarrowing &
        WorkspaceRestoreWithGatewayNarrowing = {
        copy: new WorkspaceCopy(wsId, '/tmp/fake-copy', new Set(), backup.tx, true),
        targetGeneration: '1', // First standalone staged generation.
        replaced: {
          tx: replaced.tx,
          root: '/tmp/fake-live',
          isReadable: () => true,
        },
        liveRoot: '/tmp/fake-live',
        channelsBlocked: false,
        ownerUserId: userId,
        now: restoreIso,
        restoredBy: { userId, requestId: randomUUID() },
        interruptedTurnIds: [],
        policyRestoreNarrowing: { finiteLossWorkspaceIds: [wsId], blockedCount: 0 },
        gatewayRestoreNarrowing: { writeLossWorkspaceIds: [wsId], blockedCount: 0 },
      };

      policyDecisionsCopy.restore!(readableRestore);
      callsFamily.restore!(readableRestore);

      // Readable liveAllowKept was NOT falsely closed; later closure and later call WERE carried!
      expect(listCapturedLiveWorkAllowGrantIdsInTx(backup.tx)).toEqual([liveAllowKept]);
      expect(
        inspectWorkPolicyStatementHistoryInTx(backup.tx, liveAllowClosedLater)?.closure?.cause
      ).toBe('withdrawn');
      expect(
        backup.tx.get<{ call_id: string }>(
          'SELECT call_id FROM capability_calls WHERE call_id = ?',
          callLater
        )?.call_id
      ).toBe(callLater);

      // Overlapping Audit contradiction still refuses.
      replaced.tx.run(
        `UPDATE audit_events SET outcome = 'failed' WHERE audit_event_id = ?`,
        laterClosureAuditId
      );
      expect(() => policyDecisionsCopy.restore!(readableRestore)).toThrow();
    } finally {
      backup.db.close();
      replaced.db.close();
    }
  });
});
