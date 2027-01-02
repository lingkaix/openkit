import { randomUUID } from 'node:crypto';
import { allocateEntityId, type PolicyDelegationV1Schema } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';

type PolicyDelegationV1 = z.output<typeof PolicyDelegationV1Schema>;

import { createdGoalIds, goalOperations } from '../goals/goal-commands.js';
import { approvedDomain } from '../goals/goal-decisions.js';
import { buildCommittedGoalDelegation } from '../goals/goal-delegation.js';
import {
  activateWorkPolicyStatementInTx,
  commitPolicyConsumptionEdgesInTx,
  endWorkGrantsForOwnerInTx,
  inspectWorkPolicyStatementHistoryInTx,
  readApplicableWorkGrantsInTx,
  readVerifiedStatementUseCountInTx,
  restorePolicyHistoryInTx,
  syncGoalDelegationWorkGrantInTx,
  verifyPolicyConsumptionIntegrityInTx,
  type WorkAuthorityContinuityCheck,
} from '../policy/work-policy-grants.js';
import { controlStoreFor, type StorageWriteTx } from './control-store.js';
import {
  createStorageOperationRegistry,
  executeRegisteredStorageWrite,
} from './core-write-operation-table.js';
import { readGoal } from './lifecycle-bindings-agents.js';
import { applyNativeScopeMigrations } from './migrate.js';

/** Stores the decision that the uses of a statement belong to. */
function storeDecision(tx: StorageWriteTx, decisionId: string, uses = 1): void {
  tx.run(
    `INSERT INTO permission_decisions (decision_id, result, consumption_count) VALUES (?, 'allow', ?)`,
    decisionId,
    uses
  ); // write-time-exception: this database holds only the tables of the use counter, and the writer of decisions needs all of them
}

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
      cause TEXT NOT NULL CHECK (cause IN ('container_closed', 'cancelled', 'withdrawn', 'uses_exhausted', 'authority_lost', 'expired', 'quarantine_released')),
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
        membershipId: 'mem_1',
        authorityRevision: 'rev_1',
        createdAt: '2026-12-28T00:00:01.000Z',
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['tool.invoke'],
        resources: [{ kind: 'mcp_tool', id: 'tool.a' }],
      });

      // First spend wins g1 and closes g1 atomically.
      const d1 = allocateEntityId('pd');
      storeDecision(tx, d1);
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
      storeDecision(tx, d2);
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
        storeDecision(tx, d3, 2);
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

      // The second approval still spends its own use.
      const d4 = allocateEntityId('pd');
      storeDecision(tx, d4);
      const [edge] = commitPolicyConsumptionEdgesInTx(tx, {
        decisionId: d4,
        edges: [
          { statementId: 'stmt-same-text', statementDigest: 'sha256:aaaa', grantId: g2, limit: 1 },
        ],
        nowMs: Date.parse('2026-12-28T00:01:03.000Z'),
        auditEventId: allocateEntityId('aud'),
      });
      expect(edge?.useNo).toBe(1);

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
      storeDecision(tx, d1);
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

      // Spend B, then return to A: the one use that A has left is the last one.
      const spend = db.transaction((statementDigest: string) => {
        const decisionId = allocateEntityId('pd');
        storeDecision(tx, decisionId);
        const [edge] = commitPolicyConsumptionEdgesInTx(tx, {
          decisionId,
          edges: [{ statementId: 'standing-a', statementDigest, grantId: null, limit: 2 }],
          nowMs: Date.parse('2026-12-28T00:02:00.000Z'),
          auditEventId: allocateEntityId('aud'),
        });
        return { decisionId, useNo: edge?.useNo };
      });
      const spentB = spend('sha256:digestB');
      expect(spentB.useNo).toBe(1);
      expect(spend('sha256:digestA').useNo).toBe(2);
      expect(() => spend('sha256:digestA')).toThrow(expect.objectContaining({ code: 'conflict' }));
      verifyPolicyConsumptionIntegrityInTx(tx);
      const damaged = expect.objectContaining({ code: 'recovery_required' });

      // Without its only use, B has no sequence left to check. Only the count of its decision shows the loss.
      db.exec(`DELETE FROM policy_statement_uses WHERE decision_id = '${spentB.decisionId}'`); // write-time-exception: damage, a use is lost
      expect(() => verifyPolicyConsumptionIntegrityInTx(tx)).toThrow(damaged);

      // With the use back as number 2 the count agrees, and only the gap in the sequence shows the damage.
      db.exec(
        `INSERT INTO policy_statement_uses VALUES ('${spentB.decisionId}', 0, 'standing-a', 'sha256:digestB', NULL, 2)`
      ); // write-time-exception: damage, a gap in the numbers of the uses
      expect(() => verifyPolicyConsumptionIntegrityInTx(tx)).toThrow(damaged);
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
        anchorChain: [{ kind: 'goal', id: goalId }],
        nowMs: deadlineMs - 1,
        continuity: allValidContinuity(),
      });
      expect(before.permits.map((p) => p.grantId)).toEqual([allowId]);
      expect(before.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // At exact deadline equality: permit is ineffective even before cleanup.
      const atDeadline = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId }],
        nowMs: deadlineMs,
        continuity: allValidContinuity(),
      });
      expect(atDeadline.permits).toHaveLength(0);
      expect(atDeadline.blockedPermitIds).toEqual([allowId]);
      expect(atDeadline.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // Remove then reinstate same human (membershipId changed to mem_new, no W visit):
      // old permit is blocked, restriction STILL applies!
      const afterReinstate = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId }],
        nowMs: deadlineMs - 10,
        continuity: allValidContinuity({
          hasUninterruptedMembership: ({ membershipId }) => membershipId === 'mem_new',
        }),
      });
      expect(afterReinstate.permits).toHaveLength(0);
      expect(afterReinstate.blockedPermitIds).toEqual([allowId]);
      expect(afterReinstate.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

      // Closed container anchor blocks old permit, keeps restriction.
      const afterAnchorClosed = readApplicableWorkGrantsInTx(tx, {
        anchorChain: [{ kind: 'goal', id: goalId }],
        nowMs: deadlineMs - 10,
        continuity: allValidContinuity({ isAnchorOpen: () => false }),
      });
      expect(afterAnchorClosed.permits).toHaveLength(0);
      expect(afterAnchorClosed.restrictions.map((r) => r.grantId)).toEqual([restrictId]);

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
        anchorChain: [{ kind: 'goal', id: goalId }],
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
      storeDecision(live.tx, liveDecId, 2);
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
        storeDecision(forkedBackup.tx, forkDecId);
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
        ).toThrow(
          expect.objectContaining({
            diagnostic: expect.objectContaining({ check: 'restore-consumption-prefix-fork' }),
          })
        );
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

  it('anchors Goal work grants to committed goal.create/goal.intent.revise commands on migrated 0013 SQL (S3 §4.3, SUP-S3-GOAL-COMMAND-ANCHOR-1228)', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    applyNativeScopeMigrations(db, 'workspace');
    const store = controlStoreFor(db);
    try {
      const workspaceId = allocateEntityId('ws');
      const userId = allocateEntityId('usr');
      const nowIso = '2026-12-28T04:00:00.000Z';
      let nowMs = Date.parse(nowIso);
      const expiresAt = '2026-12-28T23:00:00.000Z';
      const actor = { userId, kind: 'local' as const };
      const caller = {
        kind: 'user' as const,
        userId,
        isDeploymentAdministrator: false,
        closed: { workspaceIds: [], threadIds: [], restrictedThreadIds: [] },
      };

      db.prepare(
        `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, '{}')`
      ).run(workspaceId);
      db.prepare(
        `INSERT INTO workspace_members (membership_id, workspace_id, user_id, status, joined_at, revision, created_at, updated_at)
         VALUES ('mem_orig_1', ?, ?, 'active', ?, 1, ?, ?)`
      ).run(workspaceId, userId, nowIso, nowIso, nowIso);

      const registry = createStorageOperationRegistry([goalOperations]);
      const dbKey = `workspace:${workspaceId}`;
      vi.useFakeTimers({ toFake: ['Date'] });
      const runGoalOp = <TOp extends keyof typeof goalOperations.ops>(
        op: TOp,
        payload: unknown,
        atIso?: string
      ) => {
        if (atIso !== undefined) nowMs = Date.parse(atIso);
        vi.setSystemTime(nowMs);
        return executeRegisteredStorageWrite(
          registry,
          db,
          dbKey,
          'workspace',
          1,
          goalOperations.ops[op].op,
          payload,
          {
            dataRoot: '/tmp/openkit-s3-goal-test',
          }
        );
      };

      // 1. Creation WITHOUT explicit delegation establishes NO work grant.
      const noDelReq = randomUUID();
      const { goalId: noDelGoalId } = createdGoalIds(noDelReq);
      runGoalOp('goal.create', {
        operation: 'goal.create',
        workspaceId,
        caller,
        actor,
        requestId: noDelReq,
        intent: 'Goal without delegation',
      });
      const noDelCount = db
        .prepare(`SELECT count(*) AS count FROM work_policy_statements WHERE anchor_id = ?`)
        .get(noDelGoalId) as { count: number };
      expect(noDelCount.count).toBe(0);

      // 2. Creation WITH explicit delegation activates ONE grant keyed by the founding command Audit ID.
      const createReq = randomUUID();
      const { goalId, threadId } = createdGoalIds(createReq);
      const delegationInput = {
        id: 'goal-delegation-shared-text',
        rootCardId: null,
        notAfter: expiresAt,
        scope: {
          subjects: [{ kind: 'agent' as const, id: 'worker-alpha' }],
          actions: ['tool.use' as const],
          resources: [
            {
              kind: 'mcp-tool' as const,
              workspaceId,
              serverId: 'srv_team',
              toolName: 'search',
            },
          ],
        },
      };
      runGoalOp('goal.create', {
        operation: 'goal.create',
        workspaceId,
        caller,
        actor,
        requestId: createReq,
        intent: 'Goal with explicit delegation',
        delegation: delegationInput,
      });

      const createAudit = db
        .prepare(
          `SELECT audit_event_id AS auditEventId, request_id AS requestId, resource
           FROM audit_events WHERE action = 'goal.create' AND resource = ?`
        )
        .get(goalId) as { auditEventId: string; requestId: string; resource: string };
      expect(createAudit.requestId).toBe(createReq);

      const liveAfterCreate = db
        .prepare(
          `SELECT s.grant_id AS grantId, s.statement_id AS statementId
           FROM scoped_policy_grants g
           JOIN work_policy_statements s ON s.grant_id = g.grant_id
           WHERE s.anchor_kind = 'goal' AND s.anchor_id = ?`
        )
        .all(goalId) as { grantId: string; statementId: string }[];
      expect(liveAfterCreate).toEqual([
        { grantId: createAudit.auditEventId, statementId: 'goal-delegation-shared-text' },
      ]);

      // approvedDomain returns the committed delegation before expiry and null at deadline equality.
      const rowAfterCreate = store.read((tx) => readGoal(tx, { workspaceId, goalId }))!;
      expect(store.read((tx) => approvedDomain(tx, rowAfterCreate, nowMs))).not.toBeNull();
      expect(
        store.read((tx) => approvedDomain(tx, rowAfterCreate, Date.parse(expiresAt)))
      ).toBeNull();

      // 3. Replay of goal.create with the same requestId creates NO additional grant.
      runGoalOp('goal.create', {
        operation: 'goal.create',
        workspaceId,
        caller,
        actor,
        requestId: createReq,
        intent: 'Goal with explicit delegation',
        delegation: delegationInput,
      });
      const countAfterReplay = db
        .prepare(`SELECT count(*) AS count FROM work_policy_statements WHERE anchor_id = ?`)
        .get(goalId) as { count: number };
      expect(countAfterReplay.count).toBe(1);

      // 4. Unrelated intent edit (delegation omitted) preserves original delegationRevision and original grant_id.
      runGoalOp(
        'goal.intent.revise',
        {
          operation: 'goal.intent.revise',
          workspaceId,
          threadId,
          goalId,
          caller,
          actor,
          requestId: randomUUID(),
          expectedRevision: rowAfterCreate.goal.intentRevision,
          intent: 'Refined intent without touching delegation',
        },
        '2026-12-28T04:05:00.000Z'
      );
      const rowAfterUnrelated = store.read((tx) => readGoal(tx, { workspaceId, goalId }))!;
      expect(rowAfterUnrelated.goal.delegationRevision).toBe(0);
      expect(
        db
          .prepare(
            `SELECT s.grant_id AS grantId FROM scoped_policy_grants g
             JOIN work_policy_statements s ON s.grant_id = g.grant_id
             WHERE s.anchor_kind = 'goal' AND s.anchor_id = ?`
          )
          .all(goalId)
      ).toEqual([{ grantId: createAudit.auditEventId }]);
      expect(store.read((tx) => approvedDomain(tx, rowAfterUnrelated, nowMs))).not.toBeNull();

      // 5. Rollback of a failed revise (stale expectedRevision) creates NO Audit event and NO grant row.
      const failedReq = randomUUID();
      expect(() =>
        runGoalOp('goal.intent.revise', {
          operation: 'goal.intent.revise',
          workspaceId,
          threadId,
          goalId,
          caller,
          actor,
          requestId: failedReq,
          expectedRevision: 99,
          intent: 'Should fail on stale revision',
          delegation: delegationInput,
        })
      ).toThrow();
      expect(
        db.prepare(`SELECT count(*) AS count FROM audit_events WHERE request_id = ?`).get(failedReq)
      ).toEqual({ count: 0 });
      expect(
        db
          .prepare(`SELECT count(*) AS count FROM work_policy_statements WHERE anchor_id = ?`)
          .get(goalId)
      ).toEqual({ count: 1 });

      // Attach a restriction on this Goal to prove restrictions survive replacement, withdrawal, and closure.
      const restrictGrantId = allocateEntityId('aud');
      store.write((tx) =>
        activateWorkPolicyStatementInTx(tx, {
          grantId: restrictGrantId,
          statementId: 'goal-restriction',
          statementDigest: 'sha256:restrict1',
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'prohibit',
          membershipId: 'mem_orig_1',
          authorityRevision: '1',
          createdAt: nowIso,
          subjects: [{ kind: 'agent', id: 'worker-alpha' }],
          actions: ['tool.use'],
          resources: [{ kind: 'mcp-tool', id: `${workspaceId}:srv_team:dangerous` }],
        })
      );

      // 6. Identical replacement under a different command closes prior permit and starts a distinct grant_id.
      const replaceReq = randomUUID();
      runGoalOp(
        'goal.intent.revise',
        {
          operation: 'goal.intent.revise',
          workspaceId,
          threadId,
          goalId,
          caller,
          actor,
          requestId: replaceReq,
          expectedRevision: rowAfterUnrelated.goal.intentRevision,
          intent: 'Replace with identical delegation text',
          delegation: delegationInput,
        },
        '2026-12-28T04:10:00.000Z'
      );
      const replaceAudit = db
        .prepare(
          `SELECT audit_event_id AS auditEventId FROM audit_events WHERE request_id = ? AND action = 'goal.intent.revise'`
        )
        .get(replaceReq) as { auditEventId: string };
      expect(replaceAudit.auditEventId).not.toBe(createAudit.auditEventId);

      const firstHistory = store.read((tx) =>
        inspectWorkPolicyStatementHistoryInTx(tx, createAudit.auditEventId)
      );
      expect(firstHistory?.closure?.cause).toBe('withdrawn');
      expect(firstHistory?.closure?.auditEventId).toBe(replaceAudit.auditEventId);

      const rowAfterReplace = store.read((tx) => readGoal(tx, { workspaceId, goalId }))!;
      expect(store.read((tx) => approvedDomain(tx, rowAfterReplace, nowMs))).not.toBeNull();
      // Restriction survived replacement!
      const liveAfterReplace = store.read((tx) =>
        readApplicableWorkGrantsInTx(tx, {
          anchorChain: [{ kind: 'goal', id: goalId }],
          nowMs,
          continuity: allValidContinuity(),
        })
      );
      expect(liveAfterReplace.permits.map((p) => p.grantId)).toEqual([replaceAudit.auditEventId]);
      expect(liveAfterReplace.restrictions.map((r) => r.grantId)).toEqual([restrictGrantId]);

      // 7. Membership removal + re-admission (fresh membership_id) blocks the old permit immediately.
      db.prepare(
        `UPDATE workspace_members SET membership_id = 'mem_reinstated_2' WHERE workspace_id = ? AND user_id = ?`
      ).run(workspaceId, userId);
      expect(store.read((tx) => approvedDomain(tx, rowAfterReplace, nowMs))).toBeNull();
      db.prepare(
        `UPDATE workspace_members SET membership_id = 'mem_orig_1' WHERE workspace_id = ? AND user_id = ?`
      ).run(workspaceId, userId);
      expect(store.read((tx) => approvedDomain(tx, rowAfterReplace, nowMs))).not.toBeNull();

      // 8. Explicit withdrawal (delegation: null) closes the live permit while preserving the restriction.
      const withdrawReq = randomUUID();
      runGoalOp(
        'goal.intent.revise',
        {
          operation: 'goal.intent.revise',
          workspaceId,
          threadId,
          goalId,
          caller,
          actor,
          requestId: withdrawReq,
          expectedRevision: rowAfterReplace.goal.intentRevision,
          intent: 'Withdraw delegation explicitly',
          delegation: null,
        },
        '2026-12-28T04:15:00.000Z'
      );
      const rowAfterWithdraw = store.read((tx) => readGoal(tx, { workspaceId, goalId }))!;
      expect(store.read((tx) => approvedDomain(tx, rowAfterWithdraw, nowMs))).toBeNull();
      const replacedHistory = store.read((tx) =>
        inspectWorkPolicyStatementHistoryInTx(tx, replaceAudit.auditEventId)
      );
      expect(replacedHistory?.closure?.cause).toBe('withdrawn');

      // 9. Re-grant then close via goal.cancel -> closes live permit with 'cancelled' while preserving restriction.
      const regrantReq = randomUUID();
      runGoalOp(
        'goal.intent.revise',
        {
          operation: 'goal.intent.revise',
          workspaceId,
          threadId,
          goalId,
          caller,
          actor,
          requestId: regrantReq,
          expectedRevision: rowAfterWithdraw.goal.intentRevision,
          intent: 'Re-grant before cancel',
          delegation: delegationInput,
        },
        '2026-12-28T04:20:00.000Z'
      );
      const regrantAudit = db
        .prepare(`SELECT audit_event_id AS auditEventId FROM audit_events WHERE request_id = ?`)
        .get(regrantReq) as { auditEventId: string };
      const rowBeforeCancel = store.read((tx) => readGoal(tx, { workspaceId, goalId }))!;
      runGoalOp(
        'goal.cancel',
        {
          operation: 'goal.cancel',
          workspaceId,
          threadId,
          goalId,
          caller,
          actor,
          requestId: randomUUID(),
          expectedRevision: rowBeforeCancel.goal.changeRevision,
          reason: 'Operator cancelled goal',
          modelRole: null,
        },
        '2026-12-28T04:25:00.000Z'
      );
      const cancelledHistory = store.read((tx) =>
        inspectWorkPolicyStatementHistoryInTx(tx, regrantAudit.auditEventId)
      );
      expect(cancelledHistory?.closure?.cause).toBe('cancelled');
      const liveAfterCancel = store.read((tx) =>
        readApplicableWorkGrantsInTx(tx, {
          anchorChain: [{ kind: 'goal', id: goalId }],
          nowMs,
          continuity: allValidContinuity(),
        })
      );
      expect(liveAfterCancel.permits).toHaveLength(0);
      expect(liveAfterCancel.restrictions.map((r) => r.grantId)).toEqual([restrictGrantId]);

      // 10. Standing Goal delegation refuses external Actions and finite lifetime counts (Goal R2).
      const validCommitted = buildCommittedGoalDelegation({
        workspaceId,
        goalId,
        intentRevision: 9,
        commandRequestId: regrantReq,
        actorUserId: userId,
        authoredAt: nowIso,
        delegation: delegationInput,
      });
      const finiteDelegation: PolicyDelegationV1 = {
        ...validCommitted,
        lifetime: { ...validCommitted.lifetime, uses: 1 },
      };
      expect(() =>
        store.write((tx) =>
          syncGoalDelegationWorkGrantInTx(tx, {
            workspaceId,
            goalId,
            responsibleUserId: userId,
            actor: { kind: 'user', id: userId },
            commandAuditEventId: regrantAudit.auditEventId,
            commandRequestId: regrantReq,
            now: nowIso,
            mode: 'revise',
            delegation: finiteDelegation,
          })
        )
      ).toThrow(
        expect.objectContaining({
          diagnostic: expect.objectContaining({ check: 'goal-delegation-binding' }),
        })
      );
      const externalActionDelegation: PolicyDelegationV1 = {
        ...validCommitted,
        scope: {
          ...validCommitted.scope,
          resources: [
            {
              kind: 'external-action',
              workspaceId,
              connectionId: 'conn_1',
              actionOrigin: 'connector',
              actionId: 'send-email',
              actionVersion: '1',
            },
          ],
        },
      };
      expect(() =>
        store.write((tx) =>
          syncGoalDelegationWorkGrantInTx(tx, {
            workspaceId,
            goalId,
            responsibleUserId: userId,
            actor: { kind: 'user', id: userId },
            commandAuditEventId: regrantAudit.auditEventId,
            commandRequestId: regrantReq,
            now: nowIso,
            mode: 'revise',
            delegation: externalActionDelegation,
          })
        )
      ).toThrow(
        expect.objectContaining({
          diagnostic: expect.objectContaining({
            check: 'goal-delegation-external-action-forbidden',
          }),
        })
      );
      store.read((tx) => verifyPolicyConsumptionIntegrityInTx(tx));
    } finally {
      vi.useRealTimers();
      db.close();
    }
  });
});
