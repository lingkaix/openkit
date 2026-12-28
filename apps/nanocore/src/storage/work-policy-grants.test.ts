import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  activateWorkPolicyStatementInTx,
  commitPolicyConsumptionEdgesInTx,
  endWorkGrantsForOwnerInTx,
  inspectWorkPolicyStatementHistoryInTx,
  readApplicableWorkGrantsInTx,
  readVerifiedStatementUseCountInTx,
  restorePolicyHistoryInTx,
  verifyPolicyConsumptionIntegrityInTx,
  type WorkAuthorityContinuityCheck,
} from '../policy/work-policy-grants.js';
import type { StorageWriteTx } from './control-store.js';

function createWorkPolicyTestDb(): { db: Database.Database; tx: StorageWriteTx } {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE permission_decisions (
      decision_id TEXT PRIMARY KEY NOT NULL,
      action TEXT NOT NULL DEFAULT 'tool.invoke',
      result TEXT NOT NULL,
      consumption_count INTEGER NOT NULL DEFAULT 0 CHECK (consumption_count >= 0)
    );
    CREATE TABLE work_policy_statements (
      grant_id TEXT PRIMARY KEY NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version = 1),
      statement_id TEXT NOT NULL,
      statement_digest TEXT NOT NULL,
      anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('goal', 'task', 'thread', 'light_app_action', 'turn')),
      anchor_id TEXT NOT NULL,
      parent_grant_id TEXT REFERENCES work_policy_statements(grant_id),
      author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'agent', 'automation', 'integration', 'system')),
      author_id TEXT NOT NULL,
      responsible_user_id TEXT NOT NULL,
      effect TEXT NOT NULL CHECK (effect IN ('allow', 'prohibit', 'require_approval')),
      not_after_ms INTEGER CHECK (not_after_ms IS NULL OR (typeof(not_after_ms) = 'integer' AND not_after_ms > 0)),
      max_uses INTEGER CHECK (max_uses IS NULL OR (typeof(max_uses) = 'integer' AND max_uses > 0)),
      plan_version_id TEXT,
      approval_id TEXT,
      founding_decision_id TEXT,
      membership_id TEXT NOT NULL,
      authority_revision TEXT NOT NULL,
      credential_id TEXT,
      created_at TEXT NOT NULL,
      extensions_json TEXT
    );
    CREATE INDEX statements_by_anchor ON work_policy_statements(anchor_kind, anchor_id, grant_id);
    CREATE INDEX statements_by_parent ON work_policy_statements(parent_grant_id, grant_id) WHERE parent_grant_id IS NOT NULL;
    CREATE TABLE work_policy_statement_subjects (
      grant_id TEXT NOT NULL REFERENCES work_policy_statements(grant_id) ON DELETE RESTRICT,
      ordinal INTEGER NOT NULL CHECK (typeof(ordinal) = 'integer' AND ordinal >= 0),
      subject_kind TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      PRIMARY KEY (grant_id, ordinal)
    );
    CREATE TABLE work_policy_statement_actions (
      grant_id TEXT NOT NULL REFERENCES work_policy_statements(grant_id) ON DELETE RESTRICT,
      ordinal INTEGER NOT NULL CHECK (typeof(ordinal) = 'integer' AND ordinal >= 0),
      action TEXT NOT NULL,
      PRIMARY KEY (grant_id, ordinal)
    );
    CREATE TABLE work_policy_statement_resources (
      grant_id TEXT NOT NULL REFERENCES work_policy_statements(grant_id) ON DELETE RESTRICT,
      ordinal INTEGER NOT NULL CHECK (typeof(ordinal) = 'integer' AND ordinal >= 0),
      resource_kind TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      PRIMARY KEY (grant_id, ordinal)
    );
    CREATE TABLE scoped_policy_grants (
      grant_id TEXT PRIMARY KEY NOT NULL REFERENCES work_policy_statements(grant_id) ON DELETE RESTRICT
    );
    CREATE TABLE work_policy_grant_closures (
      grant_id TEXT PRIMARY KEY NOT NULL REFERENCES work_policy_statements(grant_id) ON DELETE RESTRICT,
      audit_event_id TEXT NOT NULL,
      cause TEXT NOT NULL CHECK (cause IN ('container_closed', 'cancelled', 'plan_superseded', 'withdrawn', 'uses_exhausted', 'authority_lost', 'expired', 'quarantine_released')),
      actor_kind TEXT,
      actor_id TEXT,
      responsible_user_id TEXT,
      effective_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    );
    CREATE TABLE policy_statement_uses (
      decision_id TEXT NOT NULL REFERENCES permission_decisions(decision_id) ON DELETE RESTRICT,
      ordinal INTEGER NOT NULL CHECK (typeof(ordinal) = 'integer' AND ordinal >= 0),
      statement_id TEXT NOT NULL,
      statement_digest TEXT NOT NULL,
      grant_id TEXT REFERENCES work_policy_statements(grant_id) ON DELETE RESTRICT,
      use_no INTEGER NOT NULL CHECK (typeof(use_no) = 'integer' AND use_no > 0),
      PRIMARY KEY (decision_id, ordinal)
    );
    CREATE UNIQUE INDEX standing_use ON policy_statement_uses(statement_id, statement_digest, use_no) WHERE grant_id IS NULL;
    CREATE UNIQUE INDEX work_use ON policy_statement_uses(grant_id, use_no) WHERE grant_id IS NOT NULL;
  `);
  const tx: StorageWriteTx = {
    get: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
      db.prepare(sqlText).get(...params) as TRow | undefined,
    all: <TRow = unknown>(sqlText: string, ...params: unknown[]) =>
      db.prepare(sqlText).all(...params) as TRow[],
    run: (sqlText: string, ...params: unknown[]) => {
      const info = db.prepare(sqlText).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
  return { db, tx };
}

function allValidContinuity(
  overrides: Partial<WorkAuthorityContinuityCheck> = {}
): WorkAuthorityContinuityCheck {
  return {
    hasUninterruptedMembership: () => true,
    hasUninterruptedAuthority: () => true,
    ...overrides,
  };
}

describe('work-policy-grants (S3 §4.3, §5.2, A-POL-8/83-85/91-96)', () => {
  it('serializes single-use spend, closes on final use, rolls back all edges on failure, and keeps identical approvals independent', () => {
    const { db, tx } = createWorkPolicyTestDb();
    try {
      const userId = allocateEntityId('usr');
      const g1 = allocateEntityId('aud');
      const g2 = allocateEntityId('aud');
      const goalId = allocateEntityId('th');

      activateWorkPolicyStatementInTx(tx, {
        grantId: g1,
        statementId: 'stmt-same-text',
        statementDigest: 'sha256:aaaa',
        anchorKind: 'goal',
        anchorId: goalId,
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'allow',
        maxUses: 1,
        planVersionId: 'plan_1',
        approvalId: 'apr_1',
        membershipId: 'mem_1',
        authorityRevision: 'rev_1',
        createdAt: '2026-12-28T00:00:00.000Z',
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['tool.invoke'],
        resources: [{ kind: 'mcp_tool', id: 'tool.a' }],
      });
      // Identical statement text + digest under a second approval spends independently.
      activateWorkPolicyStatementInTx(tx, {
        grantId: g2,
        statementId: 'stmt-same-text',
        statementDigest: 'sha256:aaaa',
        anchorKind: 'goal',
        anchorId: goalId,
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'allow',
        maxUses: 1,
        planVersionId: 'plan_1',
        approvalId: 'apr_2',
        membershipId: 'mem_1',
        authorityRevision: 'rev_1',
        createdAt: '2026-12-28T00:00:01.000Z',
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['tool.invoke'],
        resources: [{ kind: 'mcp_tool', id: 'tool.a' }],
      });

      // First spend wins g1 and closes g1 atomically.
      const d1 = allocateEntityId('pd');
      tx.run(
        `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', 1)`,
        d1
      );
      const edges1 = commitPolicyConsumptionEdgesInTx(tx, {
        decisionId: d1,
        edges: [
          { statementId: 'stmt-same-text', statementDigest: 'sha256:aaaa', grantId: g1, limit: 1 },
        ],
        nowMs: Date.parse('2026-12-28T00:01:00.000Z'),
        auditEventId: allocateEntityId('aud'),
      });
      expect(edges1[0]?.useNo).toBe(1);
      expect(edges1[0]?.exhaustedGrantId).toBe(g1);

      // Second spend on g1 conflicts immediately.
      const d2 = allocateEntityId('pd');
      tx.run(
        `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', 1)`,
        d2
      );
      expect(() =>
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: d2,
          edges: [
            {
              statementId: 'stmt-same-text',
              statementDigest: 'sha256:aaaa',
              grantId: g1,
              limit: 1,
            },
          ],
          nowMs: Date.parse('2026-12-28T00:01:01.000Z'),
          auditEventId: allocateEntityId('aud'),
        })
      ).toThrow();
      tx.run(`DELETE FROM permission_decisions WHERE decision_id = ?`, d2);

      // Independent approval g2 still has its full 1 use.
      expect(readVerifiedStatementUseCountInTx(tx, { kind: 'work', grantId: g2 })).toBe(0);

      // Transactional rollback when a second edge fails leaves the first edge unspent.
      const d3 = allocateEntityId('pd');
      const runBatch = db.transaction(() => {
        tx.run(
          `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', 2)`,
          d3
        );
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: d3,
          edges: [
            {
              statementId: 'stmt-same-text',
              statementDigest: 'sha256:aaaa',
              grantId: g2,
              limit: 1,
            },
            {
              statementId: 'stmt-same-text',
              statementDigest: 'sha256:aaaa',
              grantId: g1,
              limit: 1,
            },
          ],
          nowMs: Date.parse('2026-12-28T00:01:02.000Z'),
          auditEventId: allocateEntityId('aud'),
        });
      });
      expect(() => runBatch()).toThrow();
      expect(readVerifiedStatementUseCountInTx(tx, { kind: 'work', grantId: g2 })).toBe(0);

      // Historical inspection reconstructs exhausted g1 after operational removal.
      const history = inspectWorkPolicyStatementHistoryInTx(tx, g1);
      expect(history?.statement.responsibleUserId).toBe(userId);
      expect(history?.closure?.cause).toBe('uses_exhausted');
      expect(history?.useCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it('refuses admission on a dropped sole consumption edge or sequence gap, and keeps standing A->B->A spent', () => {
    const { db, tx } = createWorkPolicyTestDb();
    try {
      const d1 = allocateEntityId('pd');
      tx.run(
        `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', 1)`,
        d1
      );
      commitPolicyConsumptionEdgesInTx(tx, {
        decisionId: d1,
        edges: [
          { statementId: 'standing-a', statementDigest: 'sha256:digestA', grantId: null, limit: 2 },
        ],
        nowMs: Date.parse('2026-12-28T00:01:00.000Z'),
        auditEventId: allocateEntityId('aud'),
      });
      // A -> B -> A: identity is (statement_id, effective digest); returning to digestA stays at 1.
      expect(
        readVerifiedStatementUseCountInTx(tx, {
          kind: 'standing',
          statementId: 'standing-a',
          statementDigest: 'sha256:digestA',
        })
      ).toBe(1);
      expect(
        readVerifiedStatementUseCountInTx(tx, {
          kind: 'standing',
          statementId: 'standing-a',
          statementDigest: 'sha256:digestB',
        })
      ).toBe(0);

      // Corrupting by dropping the sole edge is caught by consumption_count cardinality check!
      db.exec(`DELETE FROM policy_statement_uses WHERE decision_id = '${d1}'`);
      expect(() => verifyPolicyConsumptionIntegrityInTx(tx)).toThrow();

      // Re-insert with a gap (use_no = 2 without 1) is caught by dense 1..N sequence check!
      db.exec(
        `INSERT INTO policy_statement_uses VALUES ('${d1}', 0, 'standing-a', 'sha256:digestA', NULL, 2)`
      );
      expect(() => verifyPolicyConsumptionIntegrityInTx(tx)).toThrow();
    } finally {
      db.close();
    }
  });

  it('blocks old permits after remove+reinstate without a W visit, enforces deadline equality, and preserves restrictions', () => {
    const { db, tx } = createWorkPolicyTestDb();
    try {
      const userId = allocateEntityId('usr');
      const goalId = allocateEntityId('th');
      const allowId = allocateEntityId('aud');
      const restrictId = allocateEntityId('aud');
      const deadlineMs = Date.parse('2026-12-28T01:00:00.000Z');

      activateWorkPolicyStatementInTx(tx, {
        grantId: allowId,
        statementId: 'work-allow',
        statementDigest: 'sha256:allow1',
        anchorKind: 'goal',
        anchorId: goalId,
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'allow',
        notAfterMs: deadlineMs,
        planVersionId: 'plan_1',
        membershipId: 'mem_old',
        authorityRevision: 'rev_1',
        createdAt: '2026-12-28T00:00:00.000Z',
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['tool.invoke'],
        resources: [{ kind: 'mcp_tool', id: 'tool.x' }],
      });
      activateWorkPolicyStatementInTx(tx, {
        grantId: restrictId,
        statementId: 'work-prohibit',
        statementDigest: 'sha256:prohibit1',
        anchorKind: 'goal',
        anchorId: goalId,
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'prohibit',
        membershipId: 'mem_old',
        authorityRevision: 'rev_1',
        createdAt: '2026-12-28T00:00:00.000Z',
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['tool.delete'],
        resources: [{ kind: 'mcp_tool', id: 'tool.x' }],
      });

      // Before deadline with uninterrupted membership: both permit and restriction apply.
      const before = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId: 'plan_1' }],
        nowMs: deadlineMs - 1,
        continuity: allValidContinuity(),
      });
      expect(before.permits.map((p) => p.grantId)).toEqual([allowId]);
      expect(before.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // At exact deadline equality: permit is ineffective even before cleanup.
      const atDeadline = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId: 'plan_1' }],
        nowMs: deadlineMs,
        continuity: allValidContinuity(),
      });
      expect(atDeadline.permits).toHaveLength(0);
      expect(atDeadline.blockedPermitIds).toEqual([allowId]);
      expect(atDeadline.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // Remove then reinstate same human (membershipId changed to mem_new, no W visit):
      // old permit is blocked, restriction STILL applies!
      const afterReinstate = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId: 'plan_1' }],
        nowMs: deadlineMs - 10,
        continuity: allValidContinuity({
          hasUninterruptedMembership: ({ membershipId }) => membershipId === 'mem_new',
        }),
      });
      expect(afterReinstate.permits).toHaveLength(0);
      expect(afterReinstate.blockedPermitIds).toEqual([allowId]);
      expect(afterReinstate.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // Plan replacement blocks old permit, keeps restriction.
      const afterPlanChange = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId: 'plan_2' }],
        nowMs: deadlineMs - 10,
        continuity: allValidContinuity(),
      });
      expect(afterPlanChange.permits).toHaveLength(0);
      expect(afterPlanChange.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // Closing owner with preserveRestrictions=true ends permit, keeps restriction alive.
      const closed = endWorkGrantsForOwnerInTx(tx, {
        anchorKind: 'goal',
        anchorId: goalId,
        cause: 'authority_lost',
        effectiveAt: '2026-12-28T00:30:00.000Z',
        auditEventId: allocateEntityId('aud'),
        preserveRestrictions: true,
      });
      expect(closed).toEqual([allowId]);
      const afterClose = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId, activePlanVersionId: 'plan_1' }],
        nowMs: deadlineMs - 10,
        continuity: allValidContinuity(),
      });
      expect(afterClose.permits).toHaveLength(0);
      expect(afterClose.restrictions.map((r) => r.grantId)).toEqual([restrictId]);
    } finally {
      db.close();
    }
  });

  it('preserves first standing and work spends across restore, refuses branch forks, and strips live permits on MOVE (Verdict R1 #1)', () => {
    const createFullRestoreDb = () => {
      const created = createWorkPolicyTestDb();
      created.db.exec(`
        CREATE TABLE audit_events (
          audit_event_id TEXT PRIMARY KEY NOT NULL,
          action TEXT NOT NULL,
          outcome TEXT NOT NULL
        );
      `);
      return created;
    };
    const backup = createFullRestoreDb();
    const live = createFullRestoreDb();
    try {
      const userId = allocateEntityId('usr');
      const goalId = allocateEntityId('th');
      const workPermitId = allocateEntityId('aud');
      const workRestrictId = allocateEntityId('aud');
      const nowIso = '2026-12-28T00:00:00.000Z';

      // Both backup and live start BEFORE the first standing spend and BEFORE the work permit spend.
      for (const target of [backup, live]) {
        activateWorkPolicyStatementInTx(target.tx, {
          grantId: workPermitId,
          statementId: 'work-once',
          statementDigest: 'sha256:workonce',
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'allow',
          maxUses: 1,
          membershipId: 'mem_1',
          authorityRevision: 'rev_1',
          createdAt: nowIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.send'],
          resources: [{ kind: 'mcp_tool', id: 'ext.send' }],
        });
        activateWorkPolicyStatementInTx(target.tx, {
          grantId: workRestrictId,
          statementId: 'work-ban',
          statementDigest: 'sha256:workban',
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'prohibit',
          membershipId: 'mem_1',
          authorityRevision: 'rev_1',
          createdAt: nowIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.delete'],
          resources: [{ kind: 'mcp_tool', id: 'ext.delete' }],
        });
      }

      // After backup, live consumes BOTH the first standing spend (use_no=1) and the sole work spend!
      const liveDecId = allocateEntityId('pd');
      const liveAudId = allocateEntityId('aud');
      live.tx.run(
        `INSERT INTO audit_events VALUES (?, 'permission.decision', 'succeeded')`,
        liveAudId
      );
      live.tx.run(
        `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', 2)`,
        liveDecId
      );
      commitPolicyConsumptionEdgesInTx(live.tx, {
        decisionId: liveDecId,
        edges: [
          {
            statementId: 'standing-once',
            statementDigest: 'sha256:standonce',
            grantId: null,
            limit: 1,
          },
          {
            statementId: 'work-once',
            statementDigest: 'sha256:workonce',
            grantId: workPermitId,
            limit: 1,
          },
        ],
        nowMs: Date.parse('2026-12-28T00:05:00.000Z'),
        auditEventId: liveAudId,
      });

      // Restore backup against frozen live: BOTH spends stay spent and workPermitId is closed!
      const copyAuditRow = (tx: StorageWriteTx, row: Record<string, unknown>) => {
        tx.run(
          `INSERT INTO audit_events (audit_event_id, action, outcome) VALUES (?, ?, ?)`,
          row.audit_event_id,
          row.action,
          row.outcome
        );
      };
      const copyDecisionRow = (tx: StorageWriteTx, row: Record<string, unknown>) => {
        tx.run(
          `INSERT INTO permission_decisions (decision_id, action, result, consumption_count) VALUES (?, ?, ?, ?)`,
          row.decision_id,
          row.action,
          row.result,
          row.consumption_count
        );
      };
      restorePolicyHistoryInTx(backup.tx, live.tx, {
        mode: 'restore',
        copyAuditRow,
        copyDecisionRow,
      });
      expect(
        readVerifiedStatementUseCountInTx(backup.tx, {
          kind: 'standing',
          statementId: 'standing-once',
          statementDigest: 'sha256:standonce',
        })
      ).toBe(1);
      expect(
        readVerifiedStatementUseCountInTx(backup.tx, { kind: 'work', grantId: workPermitId })
      ).toBe(1);
      const afterRestore = readApplicableWorkGrantsInTx(backup.tx, {
        anchorChain: [{ kind: 'goal', id: goalId }],
        nowMs: Date.parse('2026-12-28T00:06:00.000Z'),
        continuity: allValidContinuity(),
      });
      expect(afterRestore.permits).toHaveLength(0);
      expect(afterRestore.restrictions.map((r) => r.grantId)).toEqual([workRestrictId]);

      // Contradictory branch fork (different decision_id at use_no=1) refuses restore!
      const forkedBackup = createFullRestoreDb();
      try {
        const forkDecId = allocateEntityId('pd');
        forkedBackup.tx.run(
          `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', 1)`,
          forkDecId
        );
        commitPolicyConsumptionEdgesInTx(forkedBackup.tx, {
          decisionId: forkDecId,
          edges: [
            {
              statementId: 'standing-once',
              statementDigest: 'sha256:standonce',
              grantId: null,
              limit: 1,
            },
          ],
          nowMs: Date.parse('2026-12-28T00:04:00.000Z'),
          auditEventId: allocateEntityId('aud'),
        });
        expect(() =>
          restorePolicyHistoryInTx(forkedBackup.tx, live.tx, {
            mode: 'restore',
            copyAuditRow,
            copyDecisionRow,
          })
        ).toThrow();
      } finally {
        forkedBackup.db.close();
      }

      // MOVE mode: excludes live permits while preserving restrictions and spent uses!
      const moveDb = createFullRestoreDb();
      try {
        const movePermitId = allocateEntityId('aud');
        const moveRestrictId = allocateEntityId('aud');
        activateWorkPolicyStatementInTx(moveDb.tx, {
          grantId: movePermitId,
          statementId: 'move-allow',
          statementDigest: 'sha256:moveallow',
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'allow',
          membershipId: 'mem_1',
          authorityRevision: 'rev_1',
          createdAt: nowIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.send'],
          resources: [{ kind: 'mcp_tool', id: 'ext.send' }],
        });
        activateWorkPolicyStatementInTx(moveDb.tx, {
          grantId: moveRestrictId,
          statementId: 'move-ban',
          statementDigest: 'sha256:moveban',
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'prohibit',
          membershipId: 'mem_1',
          authorityRevision: 'rev_1',
          createdAt: nowIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.delete'],
          resources: [{ kind: 'mcp_tool', id: 'ext.delete' }],
        });
        restorePolicyHistoryInTx(moveDb.tx, null, { mode: 'move' });
        const afterMove = readApplicableWorkGrantsInTx(moveDb.tx, {
          anchorChain: [{ kind: 'goal', id: goalId }],
          nowMs: Date.parse('2026-12-28T00:06:00.000Z'),
          continuity: allValidContinuity(),
        });
        expect(afterMove.permits).toHaveLength(0);
        expect(afterMove.restrictions.map((r) => r.grantId)).toEqual([moveRestrictId]);
      } finally {
        moveDb.db.close();
      }
    } finally {
      backup.db.close();
      live.db.close();
    }
  });
});
