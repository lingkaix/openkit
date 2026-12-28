import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import { restoreGatewayHistoryInTx } from '../capability/gateway-storage.js';
import { copyPermissionDecisionRowInTx } from '../policy/policy-storage.js';
import {
  activateWorkPolicyStatementInTx,
  commitPolicyConsumptionEdgesInTx,
  inspectWorkPolicyStatementHistoryInTx,
  readApplicableWorkGrantsInTx,
  readVerifiedStatementUseCountInTx,
  restorePolicyHistoryInTx,
} from '../policy/work-policy-grants.js';
import type { StorageWriteTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';

const cleanupDirs: string[] = [];

afterAll(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function openMigratedDb(
  scope: 'core' | 'workspace' | 'user',
  workspaceId?: string
): {
  readonly db: Database.Database;
  readonly tx: StorageWriteTx;
} {
  const dir = mkdtempSync(join(tmpdir(), `openkit-restore-audit-${scope}-`));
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
  const tx: StorageWriteTx = {
    get: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => {
      const info = db.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowid: info.lastInsertRowid };
    },
  };
  return { db, tx };
}

function insertAudit(
  tx: StorageWriteTx,
  input: {
    readonly id?: string;
    readonly workspaceId?: string | null;
    readonly action: string;
    readonly resource: string;
    readonly summary: string;
    readonly outcome?: 'succeeded' | 'denied' | 'failed';
    readonly actorId: string;
    readonly occurredAt: string;
    readonly capabilityCallId?: string | null;
    readonly permissionDecisionId?: string | null;
    readonly vaultGrantId?: string | null;
    readonly purgeDecision?: {
      readonly inputHash: string;
      readonly outcome: 'purged' | 'retained' | 'unknown';
      readonly state: 'purge-pending' | 'purged' | 'unknown';
      readonly revision: number;
      readonly decidedAt: string;
    };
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
    outcome: input.outcome ?? 'succeeded',
    resource: input.resource,
    severity: 'info',
    summary: input.summary,
    capabilityCallId: input.capabilityCallId ?? null,
    permissionDecisionId: input.permissionDecisionId ?? null,
    vaultGrantId: input.vaultGrantId ?? null,
  });
  appendAuditEvent(
    tx,
    event,
    input.purgeDecision ? { purgeDecision: input.purgeDecision } : undefined
  );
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

describe('Restore positive-link selection for later Audit and Policy evidence (restore-audit-1228, S3 §4.5)', () => {
  it('Core: preserves captured server.config.update and positively linked later standing-spend, call, and Vault evidence while excluding unrelated later server.config.update events', () => {
    const backup = openMigratedDb('core');
    const replaced = openMigratedDb('core');
    try {
      const adminId = allocateEntityId('usr');
      const beforeIso = '2026-12-28T04:00:00.000Z';
      const afterIso = '2026-12-28T05:00:00.000Z';
      const standingDigest = `sha256:${'a'.repeat(64)}`;

      // Shared captured baseline in BOTH backup and replaced:
      // 1 captured server.config.update (web-0) + 1 standing use (#1) + 1 captured server call.
      const capturedConfigAudit = allocateEntityId('aud');
      const capturedDecisionId = allocateEntityId('pd');
      const capturedDecisionAudit = allocateEntityId('aud');
      const capturedCallId = allocateEntityId('cap');

      for (const { tx } of [backup, replaced]) {
        insertAudit(tx, {
          id: capturedConfigAudit,
          action: 'server.config.update',
          resource: 'config:server.jsonc',
          summary: JSON.stringify({ changedKeys: ['web-0'] }),
          actorId: adminId,
          occurredAt: beforeIso,
        });
        insertAudit(tx, {
          id: capturedDecisionAudit,
          action: 'permission.decision',
          resource: 'server:gateway',
          summary: 'Captured standing spend #1',
          actorId: adminId,
          occurredAt: beforeIso,
          permissionDecisionId: capturedDecisionId,
        });
        insertDecision(tx, {
          decisionId: capturedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: adminId,
          action: 'model.call',
          auditEventId: capturedDecisionAudit,
          createdAt: beforeIso,
          consumptionCount: 1,
        });
        commitPolicyConsumptionEdgesInTx(tx, {
          decisionId: capturedDecisionId,
          edges: [
            {
              statementId: 'server-standing-limit',
              statementDigest: standingDigest,
              grantId: null,
              limit: 2,
            },
          ],
          nowMs: Date.parse(beforeIso),
          auditEventId: capturedDecisionAudit,
        });
        tx.run(
          `INSERT INTO capability_calls (
             call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
             status, redaction_class, request_id, started_at, completed_at, source_ids_json,
             extensions_json, schema_version, policy_snapshot_id
           ) VALUES (?, NULL, 'llm', 'responses.create', 'model.core', 'prof_a', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, 'snap-1')`,
          capturedCallId,
          randomUUID(),
          beforeIso,
          beforeIso
        );
      }

      // Post-backup activity in replaced Core ONLY:
      // (a) 12 unrelated server.config.update events (web-1..web-12) -> MUST NOT displace captured state.
      const unrelatedConfigAudits: string[] = [];
      for (let i = 1; i <= 12; i += 1) {
        unrelatedConfigAudits.push(
          insertAudit(replaced.tx, {
            action: 'server.config.update',
            resource: 'config:server.jsonc',
            summary: JSON.stringify({ changedKeys: [`web-${i}`] }),
            actorId: adminId,
            occurredAt: afterIso,
          })
        );
      }
      // (b) 1 unrelated standalone permission_decisions row + audit (no spend, no call, no vault link).
      const unrelatedDecisionId = allocateEntityId('pd');
      const unrelatedDecisionAudit = insertAudit(replaced.tx, {
        action: 'permission.decision',
        resource: 'server:config',
        summary: 'Unrelated later config decision',
        actorId: adminId,
        occurredAt: afterIso,
        permissionDecisionId: unrelatedDecisionId,
      });
      insertDecision(replaced.tx, {
        decisionId: unrelatedDecisionId,
        ownerScope: 'server',
        workspaceId: null,
        actorId: adminId,
        action: 'workspace.configure',
        auditEventId: unrelatedDecisionAudit,
        createdAt: afterIso,
        consumptionCount: 0,
      });
      // (c) Genuine linked standing spend #2 (linked by policy_statement_uses + capability_calls.admission_decision_id).
      const laterSpendDecisionId = allocateEntityId('pd');
      const laterSpendAudit = insertAudit(replaced.tx, {
        action: 'permission.decision',
        resource: 'server:gateway',
        summary: 'Later standing spend #2',
        actorId: adminId,
        occurredAt: afterIso,
        permissionDecisionId: laterSpendDecisionId,
      });
      insertDecision(replaced.tx, {
        decisionId: laterSpendDecisionId,
        ownerScope: 'server',
        workspaceId: null,
        actorId: adminId,
        action: 'model.call',
        auditEventId: laterSpendAudit,
        createdAt: afterIso,
        consumptionCount: 1,
      });
      commitPolicyConsumptionEdgesInTx(replaced.tx, {
        decisionId: laterSpendDecisionId,
        edges: [
          {
            statementId: 'server-standing-limit',
            statementDigest: standingDigest,
            grantId: null,
            limit: 2,
          },
        ],
        nowMs: Date.parse(afterIso),
        auditEventId: laterSpendAudit,
      });
      const laterCallId = allocateEntityId('cap');
      replaced.tx.run(
        `INSERT INTO capability_calls (
           call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
           status, redaction_class, request_id, started_at, completed_at, source_ids_json,
           extensions_json, schema_version, admission_decision_id
         ) VALUES (?, NULL, 'llm', 'responses.create', 'model.core', 'prof_b', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, ?)`,
        laterCallId,
        randomUUID(),
        afterIso,
        afterIso,
        laterSpendDecisionId
      );
      const laterBaselineCallId = allocateEntityId('cap');
      replaced.tx.run(
        `INSERT INTO capability_calls (
           call_id, workspace_id, family, operation, capability_id, provider_ref, service_ref,
           status, redaction_class, request_id, started_at, completed_at, source_ids_json,
           extensions_json, schema_version, policy_snapshot_id
         ) VALUES (?, NULL, 'llm', 'responses.create', 'model.core', 'prof_b', NULL, 'succeeded', 'metadata-only', ?, ?, ?, '[]', '{}', 1, 'snap-1')`,
        laterBaselineCallId,
        randomUUID(),
        afterIso,
        afterIso
      );
      const laterCallAdmitAudit = insertAudit(replaced.tx, {
        action: 'capability.admit',
        resource: 'model.core',
        summary: 'Baseline server call admitted',
        actorId: adminId,
        occurredAt: afterIso,
        capabilityCallId: laterBaselineCallId,
      });

      // Run restore owners in exact production order: Policy history -> Gateway history.
      restorePolicyHistoryInTx(backup.tx, replaced.tx, {
        mode: 'restore',
        copyDecisionRow: copyPermissionDecisionRowInTx,
      });
      restoreGatewayHistoryInTx(backup.tx, replaced.tx, { server: true });

      // 1. Captured server.config.update stays at exact count 1 (none of the 12 later config updates carried).
      const configAudits = backup.tx.all<{ readonly audit_event_id: string }>(
        "SELECT audit_event_id FROM audit_events WHERE action = 'server.config.update'"
      );
      expect(configAudits.map((r) => r.audit_event_id)).toEqual([capturedConfigAudit]);
      for (const droppedId of unrelatedConfigAudits) {
        expect(
          backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', droppedId)
        ).toBeUndefined();
      }
      expect(
        backup.tx.get(
          'SELECT 1 FROM permission_decisions WHERE decision_id = ?',
          unrelatedDecisionId
        )
      ).toBeUndefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', unrelatedDecisionAudit)
      ).toBeUndefined();

      // 2. All positively linked later deciding evidence and dependencies survive!
      expect(
        readVerifiedStatementUseCountInTx(backup.tx, {
          kind: 'standing',
          statementId: 'server-standing-limit',
          statementDigest: standingDigest,
        })
      ).toBe(2);
      expect(
        backup.tx.get(
          'SELECT 1 FROM permission_decisions WHERE decision_id = ?',
          laterSpendDecisionId
        )
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', laterSpendAudit)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', laterCallAdmitAudit)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM capability_calls WHERE call_id = ?', laterCallId)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM capability_calls WHERE call_id = ?', laterBaselineCallId)
      ).toBeDefined();
    } finally {
      backup.db.close();
      replaced.db.close();
    }
  });

  it('Workspace & User: preserves work closures, live restrictions, purge decisions, and Vault links while dropping unrelated late audits, and refuses missing required evidence or overlapping contradictions', () => {
    const wsId = allocateEntityId('ws');
    const backup = openMigratedDb('workspace', wsId);
    const replaced = openMigratedDb('workspace', wsId);
    try {
      const userId = allocateEntityId('usr');
      const goalId = allocateEntityId('th');
      const beforeIso = '2026-12-28T04:00:00.000Z';
      const afterIso = '2026-12-28T05:00:00.000Z';

      const capturedGrantId = allocateEntityId('aud');
      const capturedAuditId = allocateEntityId('aud');
      for (const { tx } of [backup, replaced]) {
        insertAudit(tx, {
          id: capturedGrantId,
          workspaceId: wsId,
          action: 'goal.create',
          resource: `goal:${goalId}`,
          summary: 'Captured Goal founding command',
          actorId: userId,
          occurredAt: beforeIso,
        });
        insertAudit(tx, {
          id: capturedAuditId,
          workspaceId: wsId,
          action: 'workspace.settings.update',
          resource: `workspace:${wsId}`,
          summary: 'Captured Workspace setting',
          actorId: userId,
          occurredAt: beforeIso,
        });
        activateWorkPolicyStatementInTx(tx, {
          grantId: capturedGrantId,
          statementId: 'ws-work-once',
          statementDigest: `sha256:${'b'.repeat(64)}`,
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'allow',
          maxUses: 1,
          membershipId: 'mem-1',
          authorityRevision: 'rev-1',
          createdAt: beforeIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.send'],
          resources: [{ kind: 'mcp_tool', id: 'ext.send' }],
        });
      }

      // Post-backup in replaced Workspace:
      // 1. Unrelated late Workspace Audit -> must NOT be carried.
      const unrelatedLateAudit = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'workspace.settings.update',
        resource: `workspace:${wsId}`,
        summary: 'Unrelated late setting edit',
        actorId: userId,
        occurredAt: afterIso,
      });
      // 2. Late work-grant spend + closure + founding decision/audit -> MUST survive.
      const spendDecisionId = allocateEntityId('pd');
      const spendAuditId = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'permission.decision',
        resource: `goal:${goalId}`,
        summary: 'Consumed sole work permit use',
        actorId: userId,
        occurredAt: afterIso,
        permissionDecisionId: spendDecisionId,
      });
      insertDecision(replaced.tx, {
        decisionId: spendDecisionId,
        ownerScope: 'workspace',
        workspaceId: wsId,
        actorId: userId,
        action: 'tool.send',
        auditEventId: spendAuditId,
        createdAt: afterIso,
        consumptionCount: 1,
      });
      commitPolicyConsumptionEdgesInTx(replaced.tx, {
        decisionId: spendDecisionId,
        edges: [
          {
            statementId: 'ws-work-once',
            statementDigest: `sha256:${'b'.repeat(64)}`,
            grantId: capturedGrantId,
            limit: 1,
          },
        ],
        nowMs: Date.parse(afterIso),
        auditEventId: spendAuditId,
      });
      // 3. Late live restriction grant + founding Audit -> MUST survive.
      const lateRestrictionGrantId = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'goal.intent.revise',
        resource: `goal:${goalId}`,
        summary: 'Late restriction founding command',
        actorId: userId,
        occurredAt: afterIso,
      });
      activateWorkPolicyStatementInTx(replaced.tx, {
        grantId: lateRestrictionGrantId,
        statementId: 'ws-late-ban',
        statementDigest: `sha256:${'c'.repeat(64)}`,
        anchorKind: 'goal',
        anchorId: goalId,
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'prohibit',
        membershipId: 'mem-1',
        authorityRevision: 'rev-1',
        createdAt: afterIso,
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['tool.delete'],
        resources: [{ kind: 'mcp_tool', id: 'ext.delete' }],
      });
      // 4. Late typed purge decision Audit -> MUST survive with all typed purge_* columns intact!
      const purgeHash = `sha256:${'f'.repeat(64)}`;
      const purgeAuditId = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'worker.environment.purge',
        resource: `worker-env:${wsId}`,
        summary: 'Purged retained worker volume',
        actorId: userId,
        occurredAt: afterIso,
        purgeDecision: {
          inputHash: purgeHash,
          outcome: 'purged',
          state: 'purged',
          revision: 3,
          decidedAt: afterIso,
        },
      });
      // 5. Late Vault grant + Vault use + linked Audit & decision -> MUST survive!
      const vaultRefId = allocateEntityId('vault');
      const vaultGrantId = allocateEntityId('grant');
      const vaultDecisionId = allocateEntityId('pd');
      const vaultDecisionAuditId = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'permission.decision',
        resource: `vault-grant:${vaultGrantId}`,
        summary: 'Vault grant decision',
        actorId: userId,
        occurredAt: afterIso,
        permissionDecisionId: vaultDecisionId,
        vaultGrantId,
      });
      insertDecision(replaced.tx, {
        decisionId: vaultDecisionId,
        ownerScope: 'workspace',
        workspaceId: wsId,
        actorId: userId,
        action: 'vault.grant',
        auditEventId: vaultDecisionAuditId,
        createdAt: afterIso,
        consumptionCount: 0,
      });
      const vaultUseAuditId = insertAudit(replaced.tx, {
        workspaceId: wsId,
        action: 'vault.use',
        resource: `vault-ref:${vaultRefId}`,
        summary: 'Vault use recorded',
        actorId: userId,
        occurredAt: afterIso,
        vaultGrantId,
      });
      replaced.tx.run(
        `INSERT INTO vault_references (
           reference_id, display_name, secret_kind, status, current_version,
           created_at, updated_at
         ) VALUES (?, 'API key', 'mcp-credential', 'revoked', 1, ?, ?)`,
        vaultRefId,
        afterIso,
        afterIso
      );
      replaced.tx.run(
        `INSERT INTO vault_grants (
           grant_id, issuance, vault_reference_id, reference_scope, reference_owner_id,
           reference_generation, subject_summary, allowed_injection_paths, lifetime,
           policy_decision_id, status, created_at, schema_version
         ) VALUES (?, 'target', ?, 'workspace', ?, 1, ?, '["gateway-only"]', 'persistent', ?, 'revoked', ?, 1)`,
        vaultGrantId,
        vaultRefId,
        wsId,
        JSON.stringify({ kind: 'user', id: userId }),
        vaultDecisionId,
        afterIso
      );
      replaced.tx.run(
        `INSERT INTO vault_use_records (
           use_id, owner_scope, workspace_id, vault_reference_id, material_version,
           resolving_path, grant_id, outcome, audit_event_id, used_at
         ) VALUES (?, 'workspace', ?, ?, 1, 'grant', ?, 'succeeded', ?, ?)`,
        allocateEntityId('vu'),
        wsId,
        vaultRefId,
        vaultGrantId,
        vaultUseAuditId,
        afterIso
      );

      restorePolicyHistoryInTx(backup.tx, replaced.tx, {
        mode: 'restore',
        copyDecisionRow: copyPermissionDecisionRowInTx,
      });

      // Unrelated late audit is absent; captured audit stays.
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', capturedAuditId)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', unrelatedLateAudit)
      ).toBeUndefined();

      // Work closure, spend decision/audit, live restriction + founding audit, and purge decision survive!
      const history = inspectWorkPolicyStatementHistoryInTx(backup.tx, capturedGrantId);
      expect(history?.useCount).toBe(1);
      expect(history?.closure?.cause).toBe('uses_exhausted');
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', spendAuditId)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', lateRestrictionGrantId)
      ).toBeDefined();
      const applicable = readApplicableWorkGrantsInTx(backup.tx, {
        anchorChain: [{ kind: 'goal', id: goalId }],
        nowMs: Date.parse('2026-12-28T06:00:00.000Z'),
        continuity: {
          isAnchorOpen: () => true,
          hasUninterruptedMembership: () => true,
          hasUninterruptedAuthority: () => true,
        },
      });
      expect(applicable.permits).toHaveLength(0);
      expect(applicable.restrictions.map((r) => r.grantId)).toEqual([lateRestrictionGrantId]);
      expect(
        backup.tx.get(
          'SELECT purge_input_hash, purge_outcome, purge_state, purge_revision FROM audit_events WHERE audit_event_id = ?',
          purgeAuditId
        )
      ).toEqual({
        purge_input_hash: purgeHash,
        purge_outcome: 'purged',
        purge_state: 'purged',
        purge_revision: 3,
      });
      expect(
        backup.tx.get('SELECT 1 FROM permission_decisions WHERE decision_id = ?', vaultDecisionId)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', vaultDecisionAuditId)
      ).toBeDefined();
      expect(
        backup.tx.get('SELECT 1 FROM audit_events WHERE audit_event_id = ?', vaultUseAuditId)
      ).toBeDefined();
    } finally {
      backup.db.close();
      replaced.db.close();
    }

    // Negative controls: missing required audit dependency and overlapping audit contradiction BOTH refuse!
    const missingAuditBackup = openMigratedDb('core');
    const missingAuditReplaced = openMigratedDb('core');
    try {
      const adminId = allocateEntityId('usr');
      const decId = allocateEntityId('pd');
      const missingAudId = allocateEntityId('aud');
      insertDecision(missingAuditReplaced.tx, {
        decisionId: decId,
        ownerScope: 'server',
        workspaceId: null,
        actorId: adminId,
        action: 'model.call',
        auditEventId: missingAudId,
        createdAt: '2026-12-28T05:00:00.000Z',
        consumptionCount: 1,
      });
      commitPolicyConsumptionEdgesInTx(missingAuditReplaced.tx, {
        decisionId: decId,
        edges: [
          {
            statementId: 'missing-audit-standing',
            statementDigest: `sha256:${'9'.repeat(64)}`,
            grantId: null,
            limit: 1,
          },
        ],
        nowMs: Date.parse('2026-12-28T05:00:00.000Z'),
        auditEventId: missingAudId,
      });
      expect(() =>
        restorePolicyHistoryInTx(missingAuditBackup.tx, missingAuditReplaced.tx, {
          mode: 'restore',
          copyDecisionRow: copyPermissionDecisionRowInTx,
        })
      ).toThrow();
    } finally {
      missingAuditBackup.db.close();
      missingAuditReplaced.db.close();
    }

    const userPositiveBackup = openMigratedDb('user');
    const userPositiveReplaced = openMigratedDb('user');
    try {
      const userId = allocateEntityId('usr');
      const beforeIso = '2026-12-28T04:00:00.000Z';
      const afterIso = '2026-12-28T05:00:00.000Z';
      const userStandingDigest = `sha256:${'d'.repeat(64)}`;
      const capturedUserAudit = allocateEntityId('aud');
      for (const { tx } of [userPositiveBackup, userPositiveReplaced]) {
        insertAudit(tx, {
          id: capturedUserAudit,
          action: 'user.preference.update',
          resource: `user:${userId}`,
          summary: 'Captured User preference',
          actorId: userId,
          occurredAt: beforeIso,
        });
      }
      const unrelatedUserAudit = insertAudit(userPositiveReplaced.tx, {
        action: 'user.preference.update',
        resource: `user:${userId}`,
        summary: 'Unrelated late User preference',
        actorId: userId,
        occurredAt: afterIso,
      });
      const userSpendDecision = allocateEntityId('pd');
      const userSpendAudit = insertAudit(userPositiveReplaced.tx, {
        action: 'permission.decision',
        resource: `user:${userId}`,
        summary: 'Later User standing spend',
        actorId: userId,
        occurredAt: afterIso,
        permissionDecisionId: userSpendDecision,
      });
      insertDecision(userPositiveReplaced.tx, {
        decisionId: userSpendDecision,
        ownerScope: 'user',
        workspaceId: null,
        actorId: userId,
        action: 'tool.run',
        auditEventId: userSpendAudit,
        createdAt: afterIso,
        consumptionCount: 1,
      });
      commitPolicyConsumptionEdgesInTx(userPositiveReplaced.tx, {
        decisionId: userSpendDecision,
        edges: [
          {
            statementId: 'user-standing-limit',
            statementDigest: userStandingDigest,
            grantId: null,
            limit: 1,
          },
        ],
        nowMs: Date.parse(afterIso),
        auditEventId: userSpendAudit,
      });

      restorePolicyHistoryInTx(userPositiveBackup.tx, userPositiveReplaced.tx, {
        mode: 'restore',
        copyDecisionRow: copyPermissionDecisionRowInTx,
      });

      expect(
        userPositiveBackup.tx.get(
          'SELECT 1 FROM audit_events WHERE audit_event_id = ?',
          capturedUserAudit
        )
      ).toBeDefined();
      expect(
        userPositiveBackup.tx.get(
          'SELECT 1 FROM audit_events WHERE audit_event_id = ?',
          unrelatedUserAudit
        )
      ).toBeUndefined();
      expect(
        readVerifiedStatementUseCountInTx(userPositiveBackup.tx, {
          kind: 'standing',
          statementId: 'user-standing-limit',
          statementDigest: userStandingDigest,
        })
      ).toBe(1);
      expect(
        userPositiveBackup.tx.get(
          'SELECT 1 FROM audit_events WHERE audit_event_id = ?',
          userSpendAudit
        )
      ).toBeDefined();
    } finally {
      userPositiveBackup.db.close();
      userPositiveReplaced.db.close();
    }

    const conflictBackup = openMigratedDb('user');
    const conflictReplaced = openMigratedDb('user');
    try {
      const userId = allocateEntityId('usr');
      const sharedAuditId = allocateEntityId('aud');
      insertAudit(conflictBackup.tx, {
        id: sharedAuditId,
        action: 'user.preference.update',
        resource: `user:${userId}`,
        summary: 'Original outcome',
        outcome: 'succeeded',
        actorId: userId,
        occurredAt: '2026-12-28T04:00:00.000Z',
      });
      insertAudit(conflictReplaced.tx, {
        id: sharedAuditId,
        action: 'user.preference.update',
        resource: `user:${userId}`,
        summary: 'Tampered outcome',
        outcome: 'denied',
        actorId: userId,
        occurredAt: '2026-12-28T04:00:00.000Z',
      });
      expect(() =>
        restorePolicyHistoryInTx(conflictBackup.tx, conflictReplaced.tx, {
          mode: 'restore',
          copyDecisionRow: copyPermissionDecisionRowInTx,
        })
      ).toThrow();
    } finally {
      conflictBackup.db.close();
      conflictReplaced.db.close();
    }
  });

  it('refuses overlapping immutable attribution, target, or link contradictions before swap, allows exact matches, and requires founding Audit for carried Goal grants (restore-overlap-1228)', () => {
    const beforeIso = '2026-12-28T04:00:00.000Z';
    const afterIso = '2026-12-28T05:00:00.000Z';

    // 1. Overlapping Audit with identical action & outcome but different actor attribution refuses before mutating copyTx.
    {
      const backup = openMigratedDb('core');
      const replaced = openMigratedDb('core');
      try {
        const sharedAuditId = allocateEntityId('aud');
        const actorA = allocateEntityId('usr');
        const actorB = allocateEntityId('usr');
        insertAudit(backup.tx, {
          id: sharedAuditId,
          action: 'server.config.update',
          resource: 'config:server.jsonc',
          summary: 'Actor A update',
          outcome: 'succeeded',
          actorId: actorA,
          occurredAt: beforeIso,
        });
        insertAudit(replaced.tx, {
          id: sharedAuditId,
          action: 'server.config.update',
          resource: 'config:server.jsonc',
          summary: 'Actor A update',
          outcome: 'succeeded',
          actorId: actorB,
          occurredAt: beforeIso,
        });
        const lateDecisionId = allocateEntityId('pd');
        const lateAuditId = insertAudit(replaced.tx, {
          action: 'permission.decision',
          resource: 'server:gateway',
          summary: 'Later linked spend that must not leak on refusal',
          actorId: actorB,
          occurredAt: afterIso,
          permissionDecisionId: lateDecisionId,
        });
        insertDecision(replaced.tx, {
          decisionId: lateDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: actorB,
          action: 'model.call',
          auditEventId: lateAuditId,
          createdAt: afterIso,
          consumptionCount: 1,
        });
        commitPolicyConsumptionEdgesInTx(replaced.tx, {
          decisionId: lateDecisionId,
          edges: [
            {
              statementId: 'overlap-actor-standing',
              statementDigest: `sha256:${'1'.repeat(64)}`,
              grantId: null,
              limit: 1,
            },
          ],
          nowMs: Date.parse(afterIso),
          auditEventId: lateAuditId,
        });

        expect(() =>
          restorePolicyHistoryInTx(backup.tx, replaced.tx, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          })
        ).toThrow();
        expect(
          backup.tx.get('SELECT 1 FROM permission_decisions WHERE decision_id = ?', lateDecisionId)
        ).toBeUndefined();
      } finally {
        backup.db.close();
        replaced.db.close();
      }
    }

    // 2. Overlapping Audit with identical action & outcome but different target resource refuses before swap.
    {
      const backup = openMigratedDb('core');
      const replaced = openMigratedDb('core');
      try {
        const sharedAuditId = allocateEntityId('aud');
        const adminId = allocateEntityId('usr');
        insertAudit(backup.tx, {
          id: sharedAuditId,
          action: 'server.config.update',
          resource: 'config:server.jsonc',
          summary: 'Target A',
          outcome: 'succeeded',
          actorId: adminId,
          occurredAt: beforeIso,
        });
        insertAudit(replaced.tx, {
          id: sharedAuditId,
          action: 'server.config.update',
          resource: 'config:other.jsonc',
          summary: 'Target A',
          outcome: 'succeeded',
          actorId: adminId,
          occurredAt: beforeIso,
        });
        expect(() =>
          restorePolicyHistoryInTx(backup.tx, replaced.tx, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          })
        ).toThrow();
      } finally {
        backup.db.close();
        replaced.db.close();
      }
    }

    // 3. Overlapping Decision with identical action, result & consumption_count but different audit_event_id link refuses.
    {
      const backup = openMigratedDb('core');
      const replaced = openMigratedDb('core');
      try {
        const adminId = allocateEntityId('usr');
        const sharedDecisionId = allocateEntityId('pd');
        const auditA = allocateEntityId('aud');
        const auditB = allocateEntityId('aud');
        insertAudit(backup.tx, {
          id: auditA,
          action: 'permission.decision',
          resource: 'server:gateway',
          summary: 'Audit A',
          actorId: adminId,
          occurredAt: beforeIso,
        });
        insertAudit(replaced.tx, {
          id: auditB,
          action: 'permission.decision',
          resource: 'server:gateway',
          summary: 'Audit B',
          actorId: adminId,
          occurredAt: beforeIso,
        });
        insertDecision(backup.tx, {
          decisionId: sharedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: adminId,
          action: 'model.call',
          auditEventId: auditA,
          createdAt: beforeIso,
          consumptionCount: 0,
        });
        insertDecision(replaced.tx, {
          decisionId: sharedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: adminId,
          action: 'model.call',
          auditEventId: auditB,
          createdAt: beforeIso,
          consumptionCount: 0,
        });
        expect(() =>
          restorePolicyHistoryInTx(backup.tx, replaced.tx, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          })
        ).toThrow();
      } finally {
        backup.db.close();
        replaced.db.close();
      }
    }

    // 4. Overlapping Decision with identical action, result & consumption_count but different subject attribution refuses.
    {
      const backup = openMigratedDb('core');
      const replaced = openMigratedDb('core');
      try {
        const actorA = allocateEntityId('usr');
        const actorB = allocateEntityId('usr');
        const sharedDecisionId = allocateEntityId('pd');
        const sharedAuditId = allocateEntityId('aud');
        for (const { tx } of [backup, replaced]) {
          insertAudit(tx, {
            id: sharedAuditId,
            action: 'permission.decision',
            resource: 'server:gateway',
            summary: 'Shared audit',
            actorId: actorA,
            occurredAt: beforeIso,
          });
        }
        insertDecision(backup.tx, {
          decisionId: sharedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: actorA,
          action: 'model.call',
          auditEventId: sharedAuditId,
          createdAt: beforeIso,
          consumptionCount: 0,
        });
        insertDecision(replaced.tx, {
          decisionId: sharedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: actorB,
          action: 'model.call',
          auditEventId: sharedAuditId,
          createdAt: beforeIso,
          consumptionCount: 0,
        });
        expect(() =>
          restorePolicyHistoryInTx(backup.tx, replaced.tx, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          })
        ).toThrow();
      } finally {
        backup.db.close();
        replaced.db.close();
      }
    }

    // 5. Exact immutable match (even with distinct non-authority display summary text or JSON key order) succeeds.
    {
      const backup = openMigratedDb('core');
      const replaced = openMigratedDb('core');
      try {
        const adminId = allocateEntityId('usr');
        const sharedAuditId = allocateEntityId('aud');
        const sharedDecisionId = allocateEntityId('pd');
        insertAudit(backup.tx, {
          id: sharedAuditId,
          action: 'permission.decision',
          resource: 'server:gateway',
          summary: 'Original display summary',
          actorId: adminId,
          occurredAt: beforeIso,
          permissionDecisionId: sharedDecisionId,
        });
        insertAudit(replaced.tx, {
          id: sharedAuditId,
          action: 'permission.decision',
          resource: 'server:gateway',
          summary: 'Redacted display summary',
          actorId: adminId,
          occurredAt: beforeIso,
          permissionDecisionId: sharedDecisionId,
        });
        insertDecision(backup.tx, {
          decisionId: sharedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: adminId,
          action: 'model.call',
          auditEventId: sharedAuditId,
          createdAt: beforeIso,
          consumptionCount: 0,
        });
        insertDecision(replaced.tx, {
          decisionId: sharedDecisionId,
          ownerScope: 'server',
          workspaceId: null,
          actorId: adminId,
          action: 'model.call',
          auditEventId: sharedAuditId,
          createdAt: beforeIso,
          consumptionCount: 0,
        });
        // Reorder JSON keys in replaced subject_summary_json to verify canonical JSON equality.
        replaced.tx.run(
          'UPDATE permission_decisions SET subject_summary_json = ? WHERE decision_id = ?',
          JSON.stringify({ id: adminId, kind: 'user' }),
          sharedDecisionId
        );
        expect(() =>
          restorePolicyHistoryInTx(backup.tx, replaced.tx, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          })
        ).not.toThrow();
      } finally {
        backup.db.close();
        replaced.db.close();
      }
    }

    // 6. Carried Goal command-anchored grant (founding_decision_id IS NULL) lacking its founding command Audit refuses before swap.
    {
      const wsId = allocateEntityId('ws');
      const backup = openMigratedDb('workspace', wsId);
      const replaced = openMigratedDb('workspace', wsId);
      try {
        const userId = allocateEntityId('usr');
        const goalId = allocateEntityId('th');
        const orphanGoalGrantId = allocateEntityId('aud');
        // Insert live restriction Goal grant in replacedTx WITHOUT its founding command Audit row.
        activateWorkPolicyStatementInTx(replaced.tx, {
          grantId: orphanGoalGrantId,
          statementId: 'orphan-goal-ban',
          statementDigest: `sha256:${'e'.repeat(64)}`,
          anchorKind: 'goal',
          anchorId: goalId,
          author: { kind: 'user', id: userId },
          responsibleUserId: userId,
          effect: 'prohibit',
          membershipId: 'mem-1',
          authorityRevision: 'rev-1',
          createdAt: afterIso,
          subjects: [{ kind: 'agent', id: 'worker-1' }],
          actions: ['tool.delete'],
          resources: [{ kind: 'mcp_tool', id: 'ext.delete' }],
        });
        expect(() =>
          restorePolicyHistoryInTx(backup.tx, replaced.tx, {
            mode: 'restore',
            copyDecisionRow: copyPermissionDecisionRowInTx,
          })
        ).toThrow();
        expect(
          backup.tx.get(
            'SELECT 1 FROM work_policy_statements WHERE grant_id = ?',
            orphanGoalGrantId
          )
        ).toBeUndefined();
      } finally {
        backup.db.close();
        replaced.db.close();
      }
    }
  });
});
