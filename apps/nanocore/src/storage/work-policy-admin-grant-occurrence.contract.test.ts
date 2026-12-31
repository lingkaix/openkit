import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { allocateEntityId, PolicyDelegationV1Schema } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  insertOpenKitAccessTokenRecordInTx,
  resolveSessionDeploymentAdminTokenIdInTx,
  revokeOpenKitAccessTokenRecordInTx,
  setDefaultServerAdminTokenIdInTx,
} from '../auth/identity-tx.js';
import { applyUserDisableInTx } from '../auth/user-disable-native.js';
import {
  activateWorkPolicyStatementInTx,
  inspectWorkPolicyStatementHistoryInTx,
  readApplicableWorkGrantsInTx,
  restorePolicyHistoryInTx,
  syncGoalDelegationWorkGrantInTx,
  verifyGoalDelegationWorkGrantInTx,
} from '../policy/work-policy-grants.js';
import type { StorageWriteTx } from './control-store.js';
import { applyNativeScopeMigrations } from './migrate.js';

type PolicyDelegationV1 = z.output<typeof PolicyDelegationV1Schema>;

const WS_0016_SQL = readFileSync(
  resolve(process.cwd(), 'drizzle/workspace/0016_work_policy_grant_authority_occurrence.sql'),
  'utf8'
);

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
): { readonly db: Database.Database; readonly tx: StorageWriteTx } {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  applyNativeScopeMigrations(db, scope);
  if (scope === 'workspace' && workspaceId) {
    db.prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json) VALUES (?, 1, 1, ?)`
    ).run(workspaceId, JSON.stringify({ id: workspaceId }));
  }
  return { db, tx: wrapTx(db) };
}

function insertCoreUser(
  tx: StorageWriteTx,
  input: { readonly id: string; readonly kind: 'human' | 'local'; readonly createdAt: string }
): void {
  const createdMs = Date.parse(input.createdAt);
  tx.run(
    `INSERT INTO users (
       id, display_name, email, email_verified, image, created_at, updated_at, kind, status, disabled_at
     ) VALUES (?, 'Person', ?, 0, NULL, ?, ?, ?, 'active', NULL)`,
    input.id,
    `${input.id}@example.invalid`,
    createdMs,
    createdMs,
    input.kind
  );
}

function insertSession(
  tx: StorageWriteTx,
  input: { readonly sessionId: string; readonly userId: string; readonly expiresAtMs: number }
): void {
  const nowMs = Date.now();
  tx.run(
    `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    input.sessionId,
    input.userId,
    `sess-token-${input.sessionId}`,
    input.expiresAtMs,
    nowMs,
    nowMs
  );
}

function insertWorkspaceMember(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly membershipId: string;
    readonly revision: number;
    readonly now: string;
  }
): void {
  tx.run(
    `INSERT INTO workspace_members (
       membership_id, workspace_id, user_id, status, invitation_id,
       joined_at, removed_at, revision, created_at, updated_at
     ) VALUES (?, ?, ?, 'active', NULL, ?, NULL, ?, ?, ?)`,
    input.membershipId,
    input.workspaceId,
    input.userId,
    input.now,
    input.revision,
    input.now,
    input.now
  );
}

function makeGoalDelegation(input: {
  readonly workspaceId: string;
  readonly goalId: string;
  readonly userId: string;
  readonly requestId: string;
  readonly now: string;
  readonly notAfter?: string | undefined;
}): PolicyDelegationV1 {
  return PolicyDelegationV1Schema.parse({
    id: `del_${input.goalId}_${input.requestId.slice(0, 8)}`,
    kind: 'delegation',
    purpose: 'goal-domain',
    state: 'active',
    author: { kind: 'human', id: input.userId },
    authority: { kind: 'human', userId: input.userId },
    authoredAt: input.now,
    delegate: { kind: 'agent', id: 'goal-coordinator' },
    source: {
      workspaceId: input.workspaceId,
      goalId: input.goalId,
      intentRevision: 0,
      commandRequestId: input.requestId,
      rootCardId: null,
    },
    scope: {
      subjects: [{ kind: 'agent', id: 'worker-agent' }],
      actions: ['goal.task.run'],
      resources: [
        {
          kind: 'container',
          container: {
            owner: { kind: 'workspace', workspaceId: input.workspaceId },
            kind: 'goal',
            id: input.goalId,
          },
        },
      ],
    },
    lifetime: {
      anchor: {
        owner: { kind: 'workspace', workspaceId: input.workspaceId },
        kind: 'goal',
        id: input.goalId,
      },
      ...(input.notAfter ? { notAfter: input.notAfter } : {}),
    },
  });
}

function insertFoundingGoalAudit(
  tx: StorageWriteTx,
  input: {
    readonly workspaceId: string;
    readonly goalId: string;
    readonly userId: string;
    readonly requestId: string;
    readonly action: 'goal.create' | 'goal.intent.revise';
    readonly now: string;
  }
): string {
  const event = prepareAuditEvent({
    workspaceId: input.workspaceId,
    actor: { kind: 'user', id: input.userId },
    resource: input.goalId,
    requestId: input.requestId,
    category: 'command',
    action: input.action,
    outcome: 'succeeded',
    summary: 'Goal command recorded.',
    now: new Date(input.now),
    occurredAt: new Date(input.now),
  });
  appendAuditEvent(tx, event);
  return event.id;
}

describe('NC4 #176: Goal work-policy grant authority occurrences & continuity (9004/9005, A-POL-74/75/91, A-IDN-14..17, S3 §4.3)', () => {
  it('migrates populated pre-0016 Workspace rows exclusively to workspace-membership with FK integrity, rolls back invalid migrations, enforces SQLite branch CHECKs, and leaves User layout unchanged', () => {
    const wsId = allocateEntityId('ws');
    const userId = allocateEntityId('usr');
    const now = '2026-12-28T09:00:00.000Z';

    // Build a populated pre-0016 Workspace DB by reverting work_policy_statements to the 0013 layout.
    const ws = openMigratedDb('workspace', wsId);
    const userDb = openMigratedDb('user');
    try {
      ws.db.pragma('foreign_keys = OFF');
      ws.db.exec(`
        DROP TABLE work_policy_statements;
        CREATE TABLE work_policy_statements (
          grant_id text PRIMARY KEY NOT NULL,
          schema_version integer DEFAULT 1 NOT NULL CHECK (schema_version = 1),
          statement_id text NOT NULL,
          statement_digest text NOT NULL,
          anchor_kind text NOT NULL CHECK (anchor_kind IN ('goal', 'task', 'thread', 'light_app_action', 'turn')),
          anchor_id text NOT NULL,
          parent_grant_id text REFERENCES work_policy_statements(grant_id),
          author_kind text NOT NULL CHECK (author_kind IN ('user', 'agent', 'automation', 'integration', 'system')),
          author_id text NOT NULL,
          responsible_user_id text NOT NULL,
          effect text NOT NULL CHECK (effect IN ('allow', 'prohibit', 'require_approval')),
          not_after_ms integer CHECK (not_after_ms IS NULL OR (typeof(not_after_ms) = 'integer' AND not_after_ms > 0)),
          max_uses integer CHECK (max_uses IS NULL OR (typeof(max_uses) = 'integer' AND max_uses > 0)),
          founding_decision_id text,
          membership_id text NOT NULL,
          authority_revision text NOT NULL,
          credential_id text,
          created_at text NOT NULL,
          extensions_json text
        );
      `);
      ws.db.pragma('foreign_keys = ON');

      const parentGrantId = allocateEntityId('aud');
      const childGrantId = allocateEntityId('aud');
      const closedGrantId = allocateEntityId('aud');
      const closeAuditId = allocateEntityId('aud');
      const existingTokenId = allocateEntityId('tok');

      appendAuditEvent(
        ws.tx,
        prepareAuditEvent({
          auditEventId: closeAuditId,
          workspaceId: wsId,
          actor: { kind: 'user', id: userId },
          category: 'command',
          action: 'policy.work-grant.withdraw',
          resource: closedGrantId,
          outcome: 'succeeded',
          summary: 'Closed legacy grant.',
          now: new Date(now),
        })
      );

      // Activate parent, child, and closed legacy rows on pre-0016 schema (including legacy credential_id).
      activateWorkPolicyStatementInTx(ws.tx, {
        grantId: parentGrantId,
        statementId: 'stmt-parent',
        statementDigest: `sha256:${'1'.repeat(64)}`,
        anchorKind: 'goal',
        anchorId: 'goal-legacy',
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'allow',
        membershipId: 'mem-legacy-1',
        authorityRevision: '4',
        credentialId: existingTokenId,
        createdAt: now,
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['goal.task.run'],
        resources: [{ kind: 'container', id: `workspace:${wsId}:goal:goal-legacy` }],
      });
      activateWorkPolicyStatementInTx(ws.tx, {
        grantId: childGrantId,
        statementId: 'stmt-child',
        statementDigest: `sha256:${'2'.repeat(64)}`,
        anchorKind: 'task',
        anchorId: 'task-legacy',
        parentGrantId,
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'allow',
        membershipId: 'mem-legacy-1',
        authorityRevision: '4',
        createdAt: now,
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['goal.task.run'],
        resources: [{ kind: 'container', id: `workspace:${wsId}:goal:goal-legacy` }],
      });
      activateWorkPolicyStatementInTx(ws.tx, {
        grantId: closedGrantId,
        statementId: 'stmt-closed',
        statementDigest: `sha256:${'3'.repeat(64)}`,
        anchorKind: 'goal',
        anchorId: 'goal-legacy',
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'prohibit',
        membershipId: 'mem-legacy-1',
        authorityRevision: '4',
        createdAt: now,
        subjects: [{ kind: 'agent', id: 'worker-1' }],
        actions: ['goal.task.run'],
        resources: [{ kind: 'container', id: `workspace:${wsId}:goal:goal-legacy` }],
      });
      ws.tx.run(
        `INSERT INTO work_policy_grant_closures (
           grant_id, audit_event_id, cause, actor_kind, actor_id, responsible_user_id, effective_at, recorded_at
         ) VALUES (?, ?, 'withdrawn', 'user', ?, NULL, ?, ?)`,
        closedGrantId,
        closeAuditId,
        userId,
        now,
        now
      );

      // Interrupted/invalid migration rollback proof: corrupt a legacy row with empty membership_id,
      // run 0016 inside a transaction -> fails CHECK and rolls back cleanly; fix & retry succeeds!
      ws.db
        .prepare(`UPDATE work_policy_statements SET membership_id = '' WHERE grant_id = ?`)
        .run(closedGrantId);
      const run0016 = ws.db.transaction(() => {
        for (const stmt of WS_0016_SQL.split('--> statement-breakpoint')) {
          const trimmed = stmt.trim();
          if (trimmed) ws.db.exec(trimmed);
        }
      });
      expect(() => run0016()).toThrow(/CHECK constraint failed/);
      // Rolled back cleanly: pre-0016 schema still intact (no authority_kind column yet).
      expect(
        ws.tx.get(
          `SELECT 1 FROM pragma_table_info('work_policy_statements') WHERE name = 'authority_kind'`
        )
      ).toBeUndefined();

      // Repair the corrupt row and retry 0016 -> succeeds cleanly with zero FK violations!
      ws.db
        .prepare(
          `UPDATE work_policy_statements SET membership_id = 'mem-legacy-1' WHERE grant_id = ?`
        )
        .run(closedGrantId);
      run0016();

      const loadedParent = inspectWorkPolicyStatementHistoryInTx(ws.tx, parentGrantId);
      expect(loadedParent?.statement.authority).toEqual({
        kind: 'workspace-membership',
        membershipId: 'mem-legacy-1',
        authorityRevision: '4',
        credentialId: existingTokenId,
      });
      expect(
        inspectWorkPolicyStatementHistoryInTx(ws.tx, childGrantId)?.statement.parentGrantId
      ).toBe(parentGrantId);
      expect(inspectWorkPolicyStatementHistoryInTx(ws.tx, closedGrantId)?.closure?.cause).toBe(
        'withdrawn'
      );

      // SQLite CHECKs directly reject unknown kinds, mixed columns, missing IDs, and wrong prefixes.
      const tryRawInsert = (cols: {
        kind: string;
        membershipId: string | null;
        authorityRevision: string | null;
        credentialId: string | null;
        authSessionId: string | null;
        deploymentId: string | null;
      }) =>
        ws.db
          .prepare(
            `INSERT INTO work_policy_statements (
               grant_id, schema_version, statement_id, statement_digest, anchor_kind, anchor_id,
               parent_grant_id, author_kind, author_id, responsible_user_id, effect,
               not_after_ms, max_uses, founding_decision_id,
               authority_kind, membership_id, authority_revision, credential_id,
               auth_session_id, deployment_id, created_at, extensions_json
             ) VALUES (?, 1, 's', 'd', 'goal', 'g', NULL, 'user', ?, ?, 'allow', NULL, NULL, NULL,
                       ?, ?, ?, ?, ?, ?, ?, NULL)`
          )
          .run(
            allocateEntityId('aud'),
            userId,
            userId,
            cols.kind,
            cols.membershipId,
            cols.authorityRevision,
            cols.credentialId,
            cols.authSessionId,
            cols.deploymentId,
            now
          );

      // Unknown kind
      expect(() =>
        tryRawInsert({
          kind: 'synthetic-admin',
          membershipId: null,
          authorityRevision: null,
          credentialId: allocateEntityId('tok'),
          authSessionId: null,
          deploymentId: null,
        })
      ).toThrow(/CHECK/);
      // Wrong prefix (non-tok_ credential ID rejected by CHECK)
      expect(() =>
        tryRawInsert({
          kind: 'administrator-access-token',
          membershipId: null,
          authorityRevision: null,
          credentialId: ['bad', 'prefix', 'credential'].join('_'),
          authSessionId: null,
          deploymentId: null,
        })
      ).toThrow(/CHECK/);
      // Mixed membership + token
      expect(() =>
        tryRawInsert({
          kind: 'administrator-access-token',
          membershipId: 'mem-1',
          authorityRevision: null,
          credentialId: allocateEntityId('tok'),
          authSessionId: null,
          deploymentId: null,
        })
      ).toThrow(/CHECK/);
      // Session missing auth_session_id
      expect(() =>
        tryRawInsert({
          kind: 'administrator-auth-session',
          membershipId: null,
          authorityRevision: null,
          credentialId: allocateEntityId('tok'),
          authSessionId: null,
          deploymentId: null,
        })
      ).toThrow(/CHECK/);
      // Local admin with invented credential_id
      expect(() =>
        tryRawInsert({
          kind: 'local-deployment-administrator',
          membershipId: null,
          authorityRevision: null,
          credentialId: allocateEntityId('tok'),
          authSessionId: null,
          deploymentId: allocateEntityId('dep'),
        })
      ).toThrow(/CHECK/);

      // User DB layout remains unchanged (no authority_kind column) and membership grants still work.
      expect(
        userDb.tx.get(
          `SELECT 1 FROM pragma_table_info('work_policy_statements') WHERE name = 'authority_kind'`
        )
      ).toBeUndefined();
      const userGrantId = allocateEntityId('aud');
      activateWorkPolicyStatementInTx(userDb.tx, {
        grantId: userGrantId,
        statementId: 'u-stmt',
        statementDigest: `sha256:${'4'.repeat(64)}`,
        anchorKind: 'goal',
        anchorId: 'u-goal',
        author: { kind: 'user', id: userId },
        responsibleUserId: userId,
        effect: 'allow',
        membershipId: 'u-mem',
        authorityRevision: '1',
        createdAt: now,
        subjects: [{ kind: 'user', id: userId }],
        actions: ['goal.task.run'],
        resources: [{ kind: 'container', id: `user:${userId}:goal:u-goal` }],
      });
      expect(
        inspectWorkPolicyStatementHistoryInTx(userDb.tx, userGrantId)?.statement.authorityKind
      ).toBe('workspace-membership');
    } finally {
      ws.db.close();
      userDb.db.close();
    }
  });

  it('enforces exact administrator-access-token, administrator-auth-session, local-deployment-administrator, and workspace-membership continuity without substitution', () => {
    const wsId = allocateEntityId('ws');
    const core = openMigratedDb('core');
    const ws = openMigratedDb('workspace', wsId);
    const t0 = '2026-12-28T08:00:00.000Z';
    const t1 = '2026-12-28T09:00:00.000Z';
    const t2 = '2026-12-28T09:30:00.000Z';
    const t3 = '2026-12-28T10:00:00.000Z';
    const dep1 = allocateEntityId('dep');
    const dep2 = allocateEntityId('dep');

    try {
      const adminId = allocateEntityId('usr');
      const localUserId = allocateEntityId('usr');
      const memberId = allocateEntityId('usr');
      insertCoreUser(core.tx, { id: adminId, kind: 'human', createdAt: t0 });
      insertCoreUser(core.tx, { id: localUserId, kind: 'local', createdAt: t0 });
      insertCoreUser(core.tx, { id: memberId, kind: 'human', createdAt: t0 });

      const issuerTok = allocateEntityId('tok');
      const tokenA = allocateEntityId('tok');
      const tokenB = allocateEntityId('tok');
      const sessionA = allocateEntityId('auth');
      const sessionB = allocateEntityId('auth');

      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: issuerTok,
        tokenHash: '1'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: t0,
        expiresAt: '2026-12-28T12:00:00.000Z',
      });
      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: tokenA,
        tokenHash: '2'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: { kind: 'token', id: issuerTok },
        issuedAt: t0,
        expiresAt: '2026-12-28T11:00:00.000Z',
      });
      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: tokenB,
        tokenHash: '3'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: t0,
        expiresAt: '2026-12-28T12:00:00.000Z',
      });
      setDefaultServerAdminTokenIdInTx(core.tx, adminId, tokenA, new Date(t0));
      insertSession(core.tx, { sessionId: sessionA, userId: adminId, expiresAtMs: Date.parse(t3) });
      insertSession(core.tx, {
        sessionId: sessionB,
        userId: adminId,
        expiresAtMs: Date.parse('2026-12-28T12:00:00.000Z'),
      });

      // 1. Non-member Web session admin creates a Goal grant -> bound to administrator-auth-session.
      const goalSessId = 'goal-sess';
      const reqSess = randomUUID();
      const delSess = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalSessId,
        userId: adminId,
        requestId: reqSess,
        now: t1,
      });
      const audSess = insertFoundingGoalAudit(ws.tx, {
        workspaceId: wsId,
        goalId: goalSessId,
        userId: adminId,
        requestId: reqSess,
        action: 'goal.create',
        now: t1,
      });
      const syncSess = syncGoalDelegationWorkGrantInTx(ws.tx, {
        workspaceId: wsId,
        goalId: goalSessId,
        responsibleUserId: adminId,
        actor: { kind: 'user', id: adminId },
        authActor: { userId: adminId, kind: 'session', sessionId: sessionA, adminTokenId: tokenA },
        coreTx: core.tx,
        coreMode: 'server',
        commandAuditEventId: audSess,
        commandRequestId: reqSess,
        now: t1,
        mode: 'create',
        delegation: delSess,
        credentialId: tokenA,
      });
      expect(syncSess.kind).toBe('activated');
      expect(inspectWorkPolicyStatementHistoryInTx(ws.tx, audSess)?.statement.authority).toEqual({
        kind: 'administrator-auth-session',
        authSessionId: sessionA,
        credentialId: tokenA,
      });
      // Zero synthetic membership row created!
      expect(
        ws.tx.get(
          `SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?`,
          wsId,
          adminId
        )
      ).toBeUndefined();

      // Missing coreTx fails closed for admin grant.
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t2),
        })
      ).toBe(false);

      // Valid with ordered coreTx.
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t2),
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // Unchanged same-token default selection (A -> A) updates server_settings.updated_at yet
      // PRESERVES continuity!
      expect(setDefaultServerAdminTokenIdInTx(core.tx, adminId, tokenA, new Date(t2))).toBe(true);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t2) + 1_000,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // The grant ends exactly when the browser session ends, while its token still lives.
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t3),
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(false);

      // Explicit A -> B -> A preferred-token selection: prove the live selection itself at each
      // step and verify the same grant bound to (sessionA, tokenA) stays valid before, during B,
      // and back on A (d8c904d0/3472943d, LINE-Q V-5 8d972ea5).
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 1_500))
      ).toBe(tokenA);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t2) + 1_500,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);
      expect(
        setDefaultServerAdminTokenIdInTx(core.tx, adminId, tokenB, new Date(Date.parse(t2) + 2_000))
      ).toBe(true);
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 2_200))
      ).toBe(tokenB);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t2) + 2_200,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);
      expect(
        setDefaultServerAdminTokenIdInTx(core.tx, adminId, tokenA, new Date(Date.parse(t2) + 2_500))
      ).toBe(true);
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 2_700))
      ).toBe(tokenA);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSess,
          nowMs: Date.parse(t2) + 2_700,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // A real replacement (goal.intent.revise) uses the live selected token (tokenB).
      expect(
        setDefaultServerAdminTokenIdInTx(core.tx, adminId, tokenB, new Date(Date.parse(t2) + 3_000))
      ).toBe(true);
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 3_200))
      ).toBe(tokenB);
      const reqSessRevise = randomUUID();
      const delSessRevise = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalSessId,
        userId: adminId,
        requestId: reqSessRevise,
        now: new Date(Date.parse(t2) + 3_500).toISOString(),
      });
      const audSessRevise = insertFoundingGoalAudit(ws.tx, {
        workspaceId: wsId,
        goalId: goalSessId,
        userId: adminId,
        requestId: reqSessRevise,
        action: 'goal.intent.revise',
        now: new Date(Date.parse(t2) + 3_500).toISOString(),
      });
      syncGoalDelegationWorkGrantInTx(ws.tx, {
        workspaceId: wsId,
        goalId: goalSessId,
        responsibleUserId: adminId,
        actor: { kind: 'user', id: adminId },
        authActor: {
          userId: adminId,
          kind: 'session',
          sessionId: sessionA,
          adminTokenId: tokenB,
        },
        coreTx: core.tx,
        coreMode: 'server',
        commandAuditEventId: audSessRevise,
        commandRequestId: reqSessRevise,
        now: new Date(Date.parse(t2) + 3_500).toISOString(),
        mode: 'revise',
        delegation: delSessRevise,
        credentialId: tokenB,
      });
      expect(
        inspectWorkPolicyStatementHistoryInTx(ws.tx, audSessRevise)?.statement.authority
      ).toEqual({
        kind: 'administrator-auth-session',
        authSessionId: sessionA,
        credentialId: tokenB,
      });
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalSessId,
          responsibleUserId: adminId,
          delegation: delSessRevise,
          nowMs: Date.parse(t2) + 4_000,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // 2. Dual-role administrator (BOTH member AND server-admin bearer Token): admin wins over
      //    member, and revoking the Token ends the grant even while active membership stays!
      insertWorkspaceMember(ws.tx, {
        workspaceId: wsId,
        userId: adminId,
        membershipId: 'mem-dual-1',
        revision: 1,
        now: t1,
      });
      const goalTokId = 'goal-tok';
      const reqTok = randomUUID();
      const delTok = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalTokId,
        userId: adminId,
        requestId: reqTok,
        now: t1,
      });
      const audTok = insertFoundingGoalAudit(ws.tx, {
        workspaceId: wsId,
        goalId: goalTokId,
        userId: adminId,
        requestId: reqTok,
        action: 'goal.create',
        now: t1,
      });
      syncGoalDelegationWorkGrantInTx(ws.tx, {
        workspaceId: wsId,
        goalId: goalTokId,
        responsibleUserId: adminId,
        actor: { kind: 'user', id: adminId },
        authActor: {
          userId: adminId,
          kind: 'token',
          tokenId: tokenA,
          tokenScope: 'server-admin',
          tokenWorkspaceIds: [],
        },
        coreTx: core.tx,
        coreMode: 'server',
        commandAuditEventId: audTok,
        commandRequestId: reqTok,
        now: t1,
        mode: 'create',
        delegation: delTok,
        credentialId: tokenA,
      });
      expect(inspectWorkPolicyStatementHistoryInTx(ws.tx, audTok)?.statement.authority).toEqual({
        kind: 'administrator-access-token',
        credentialId: tokenA,
      });
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalTokId,
          responsibleUserId: adminId,
          delegation: delTok,
          nowMs: Date.parse(t2),
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // Revoking issuerTok in tokenA's lineage immediately ends tokenA's Goal grant even though
      // tokenB and active membership mem-dual-1 remain!
      revokeOpenKitAccessTokenRecordInTx(core.tx, issuerTok, new Date(t2));
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalTokId,
          responsibleUserId: adminId,
          delegation: delTok,
          nowMs: Date.parse(t2) + 1_000,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(false);

      // Loss before commit: create a live Goal grant under tokenB, then attempt revise with the
      // revoked tokenA inside a SQLite transaction. It must refuse before commit and roll back,
      // leaving tokenB's active grant untouched with zero partial closures or replacement rows.
      const goalReviseId = 'goal-revise-rollback';
      const reqReviseBase = randomUUID();
      const delReviseBase = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalReviseId,
        userId: adminId,
        requestId: reqReviseBase,
        now: t2,
      });
      const audReviseBase = insertFoundingGoalAudit(ws.tx, {
        workspaceId: wsId,
        goalId: goalReviseId,
        userId: adminId,
        requestId: reqReviseBase,
        action: 'goal.create',
        now: t2,
      });
      syncGoalDelegationWorkGrantInTx(ws.tx, {
        workspaceId: wsId,
        goalId: goalReviseId,
        responsibleUserId: adminId,
        actor: { kind: 'user', id: adminId },
        authActor: {
          userId: adminId,
          kind: 'token',
          tokenId: tokenB,
          tokenScope: 'server-admin',
          tokenWorkspaceIds: [],
        },
        coreTx: core.tx,
        coreMode: 'server',
        commandAuditEventId: audReviseBase,
        commandRequestId: reqReviseBase,
        now: t2,
        mode: 'create',
        delegation: delReviseBase,
        credentialId: tokenB,
      });
      const priorClosures =
        ws.tx.get<{ readonly c: number }>('SELECT COUNT(*) AS c FROM work_policy_grant_closures')
          ?.c ?? 0;
      expect(() =>
        ws.db.transaction(() => {
          const reqLost = randomUUID();
          const audLost = insertFoundingGoalAudit(ws.tx, {
            workspaceId: wsId,
            goalId: goalReviseId,
            userId: adminId,
            requestId: reqLost,
            action: 'goal.intent.revise',
            now: t2,
          });
          syncGoalDelegationWorkGrantInTx(ws.tx, {
            workspaceId: wsId,
            goalId: goalReviseId,
            responsibleUserId: adminId,
            actor: { kind: 'user', id: adminId },
            authActor: {
              userId: adminId,
              kind: 'token',
              tokenId: tokenA,
              tokenScope: 'server-admin',
              tokenWorkspaceIds: [],
            },
            coreTx: core.tx,
            coreMode: 'server',
            commandAuditEventId: audLost,
            commandRequestId: reqLost,
            now: t2,
            mode: 'revise',
            delegation: makeGoalDelegation({
              workspaceId: wsId,
              goalId: goalReviseId,
              userId: adminId,
              requestId: reqLost,
              now: t2,
            }),
            credentialId: tokenA,
          });
        })()
      ).toThrow();
      expect(
        ws.tx.get<{ readonly c: number }>('SELECT COUNT(*) AS c FROM work_policy_grant_closures')?.c
      ).toBe(priorClosures);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalReviseId,
          responsibleUserId: adminId,
          delegation: delReviseBase,
          nowMs: Date.parse(t2) + 1_000,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // 3. Local deployment administrator (no credential, bound to deploymentId + local mode).
      const goalLocalId = 'goal-local';
      const reqLocal = randomUUID();
      const delLocal = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalLocalId,
        userId: localUserId,
        requestId: reqLocal,
        now: t1,
      });
      const audLocal = insertFoundingGoalAudit(ws.tx, {
        workspaceId: wsId,
        goalId: goalLocalId,
        userId: localUserId,
        requestId: reqLocal,
        action: 'goal.create',
        now: t1,
      });
      syncGoalDelegationWorkGrantInTx(ws.tx, {
        workspaceId: wsId,
        goalId: goalLocalId,
        responsibleUserId: localUserId,
        actor: { kind: 'user', id: localUserId },
        authActor: { userId: localUserId, kind: 'local' },
        coreTx: core.tx,
        deploymentId: dep1,
        coreMode: 'local',
        commandAuditEventId: audLocal,
        commandRequestId: reqLocal,
        now: t1,
        mode: 'create',
        delegation: delLocal,
      });
      expect(inspectWorkPolicyStatementHistoryInTx(ws.tx, audLocal)?.statement.authority).toEqual({
        kind: 'local-deployment-administrator',
        deploymentId: dep1,
      });
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalLocalId,
          responsibleUserId: localUserId,
          delegation: delLocal,
          nowMs: Date.parse(t2),
          coreTx: core.tx,
          deploymentId: dep1,
          coreMode: 'local',
        })
      ).toBe(true);
      // Changed deployment (Host move / restore to another deployment) ends local grant!
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalLocalId,
          responsibleUserId: localUserId,
          delegation: delLocal,
          nowMs: Date.parse(t2),
          coreTx: core.tx,
          deploymentId: dep2,
          coreMode: 'local',
        })
      ).toBe(false);
      // Running in server mode (or unset coreMode) ends local grant!
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalLocalId,
          responsibleUserId: localUserId,
          delegation: delLocal,
          nowMs: Date.parse(t2),
          coreTx: core.tx,
          deploymentId: dep1,
          coreMode: 'server',
        })
      ).toBe(false);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalLocalId,
          responsibleUserId: localUserId,
          delegation: delLocal,
          nowMs: Date.parse(t2),
          coreTx: core.tx,
          deploymentId: dep1,
        })
      ).toBe(false);
      // Intervening local -> server -> local boot permanently ends the prior local grant!
      appendAuditEvent(
        core.tx,
        prepareAuditEvent({
          workspaceId: null,
          action: 'deployment.mode.server-started',
          category: 'system',
          actor: { kind: 'system', id: 'openkit-boot', responsibleUserId: null },
          outcome: 'succeeded',
          resource: `deployment:${dep1}`,
          severity: 'info',
          now: new Date(t2),
          occurredAt: new Date(t2),
          summary: 'NanoCore started in server mode.',
        })
      );
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalLocalId,
          responsibleUserId: localUserId,
          delegation: delLocal,
          nowMs: Date.parse(t2) + 5_000,
          coreTx: core.tx,
          deploymentId: dep1,
          coreMode: 'local',
        })
      ).toBe(false);

      // 4. Member grant: user disable + re-enable permanently ends continuity, while restrictions survive!
      insertWorkspaceMember(ws.tx, {
        workspaceId: wsId,
        userId: memberId,
        membershipId: 'mem-only-1',
        revision: 1,
        now: t1,
      });
      const goalMemId = 'goal-mem';
      const reqMem = randomUUID();
      const delMem = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalMemId,
        userId: memberId,
        requestId: reqMem,
        now: t1,
      });
      const audMem = insertFoundingGoalAudit(ws.tx, {
        workspaceId: wsId,
        goalId: goalMemId,
        userId: memberId,
        requestId: reqMem,
        action: 'goal.create',
        now: t1,
      });
      syncGoalDelegationWorkGrantInTx(ws.tx, {
        workspaceId: wsId,
        goalId: goalMemId,
        responsibleUserId: memberId,
        actor: { kind: 'user', id: memberId },
        coreTx: core.tx,
        commandAuditEventId: audMem,
        commandRequestId: reqMem,
        now: t1,
        mode: 'create',
        delegation: delMem,
      });
      // Add a restriction on the same Goal anchor — must survive user disable!
      const restrictId = allocateEntityId('aud');
      activateWorkPolicyStatementInTx(ws.tx, {
        grantId: restrictId,
        statementId: 'stmt-prohibit',
        statementDigest: `sha256:${'9'.repeat(64)}`,
        anchorKind: 'goal',
        anchorId: goalMemId,
        author: { kind: 'user', id: memberId },
        responsibleUserId: memberId,
        effect: 'prohibit',
        membershipId: 'mem-only-1',
        authorityRevision: '1',
        createdAt: t1,
        subjects: [{ kind: 'agent', id: 'worker-agent' }],
        actions: ['goal.task.run'],
        resources: [{ kind: 'container', id: `workspace:${wsId}:goal:${goalMemId}` }],
      });
      applyUserDisableInTx(core.tx, {
        actorId: adminId,
        requestId: randomUUID(),
        targetUserId: memberId,
        now: new Date(t2),
      });
      // Even if user row is flipped back to active, intervening user.disable Audit permanently blocks the grant.
      core.tx.run(`UPDATE users SET status = 'active', disabled_at = NULL WHERE id = ?`, memberId);
      expect(
        verifyGoalDelegationWorkGrantInTx(ws.tx, {
          workspaceId: wsId,
          goalId: goalMemId,
          responsibleUserId: memberId,
          delegation: delMem,
          nowMs: Date.parse(t2) + 1_000,
          coreTx: core.tx,
        })
      ).toBe(false);
      // Restriction survives!
      const applicableAfterDisable = readApplicableWorkGrantsInTx(ws.tx, {
        anchorChain: [{ kind: 'goal', id: goalMemId }],
        nowMs: Date.parse(t2) + 1_000,
        continuity: {
          hasUninterruptedMembership: () => false,
          hasUninterruptedAuthority: () => false,
        },
      });
      expect(applicableAfterDisable.permits).toEqual([]);
      expect(applicableAfterDisable.restrictions.map((r) => r.grantId)).toEqual([restrictId]);
    } finally {
      core.db.close();
      ws.db.close();
    }
  });

  it('refuses overlapping restore work statements with differing authority occurrences and keeps session grant valid across preferred-token change until original Token is revoked despite usable alternative (d8c904d0/3472943d)', () => {
    const wsId = allocateEntityId('ws');
    const core = openMigratedDb('core');
    const copy = openMigratedDb('workspace', wsId);
    const replaced = openMigratedDb('workspace', wsId);
    const t0 = '2026-12-28T08:00:00.000Z';
    const t1 = '2026-12-28T09:00:00.000Z';
    const t2 = '2026-12-28T09:30:00.000Z';

    try {
      const adminId = allocateEntityId('usr');
      insertCoreUser(core.tx, { id: adminId, kind: 'human', createdAt: t0 });
      const tokA = allocateEntityId('tok');
      const tokB = allocateEntityId('tok');
      const sessA = allocateEntityId('auth');
      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: tokA,
        tokenHash: 'a'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: t0,
        expiresAt: '2026-12-28T12:00:00.000Z',
      });
      insertSession(core.tx, {
        sessionId: sessA,
        userId: adminId,
        expiresAtMs: Date.parse('2026-12-28T12:00:00.000Z'),
      });

      // No explicit default set: session grant binds to fallback tokA.
      const goalId = 'goal-fallback';
      const reqId = randomUUID();
      const del = makeGoalDelegation({
        workspaceId: wsId,
        goalId,
        userId: adminId,
        requestId: reqId,
        now: t1,
      });
      const audId = insertFoundingGoalAudit(copy.tx, {
        workspaceId: wsId,
        goalId,
        userId: adminId,
        requestId: reqId,
        action: 'goal.create',
        now: t1,
      });
      syncGoalDelegationWorkGrantInTx(copy.tx, {
        workspaceId: wsId,
        goalId,
        responsibleUserId: adminId,
        actor: { kind: 'user', id: adminId },
        authActor: { userId: adminId, kind: 'session', sessionId: sessA, adminTokenId: tokA },
        coreTx: core.tx,
        coreMode: 'server',
        commandAuditEventId: audId,
        commandRequestId: reqId,
        now: t1,
        mode: 'create',
        delegation: del,
        credentialId: tokA,
      });
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t1) + 1_000))
      ).toBe(tokA);
      expect(
        verifyGoalDelegationWorkGrantInTx(copy.tx, {
          workspaceId: wsId,
          goalId,
          responsibleUserId: adminId,
          delegation: del,
          nowMs: Date.parse(t1) + 1_000,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // Fallback selection A -> B -> A without an explicit default: issuing newer server-admin
      // tokB switches live fallback selection to tokB, and revoking tokB returns fallback to tokA.
      // The grant bound to (sessA, tokA) stays valid before, during tokB, and back on tokA.
      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: tokB,
        tokenHash: 'b'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: t2,
        expiresAt: '2026-12-28T12:00:00.000Z',
      });
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 200))
      ).toBe(tokB);
      expect(
        verifyGoalDelegationWorkGrantInTx(copy.tx, {
          workspaceId: wsId,
          goalId,
          responsibleUserId: adminId,
          delegation: del,
          nowMs: Date.parse(t2) + 200,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);
      revokeOpenKitAccessTokenRecordInTx(core.tx, tokB, new Date(Date.parse(t2) + 400));
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 600))
      ).toBe(tokA);
      expect(
        verifyGoalDelegationWorkGrantInTx(copy.tx, {
          workspaceId: wsId,
          goalId,
          responsibleUserId: adminId,
          delegation: del,
          nowMs: Date.parse(t2) + 600,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // Independent loss causes with an independently usable alternative server-admin Token tokAlt
      // and live session sessA (LINE-Q V-5 8d972ea5 / 65ca5fd4):
      // (a) Ending the exact original session refuses use while tokA, tokAlt, and sessA stay usable.
      const sessForLoss = allocateEntityId('auth');
      const tokAlt = allocateEntityId('tok');
      insertSession(core.tx, {
        sessionId: sessForLoss,
        userId: adminId,
        expiresAtMs: Date.parse('2026-12-28T12:00:00.000Z'),
      });
      const goalSessLossId = 'goal-sess-loss';
      const reqSessLoss = randomUUID();
      const delSessLoss = makeGoalDelegation({
        workspaceId: wsId,
        goalId: goalSessLossId,
        userId: adminId,
        requestId: reqSessLoss,
        now: new Date(Date.parse(t2) + 700).toISOString(),
      });
      const audSessLoss = insertFoundingGoalAudit(copy.tx, {
        workspaceId: wsId,
        goalId: goalSessLossId,
        userId: adminId,
        requestId: reqSessLoss,
        action: 'goal.create',
        now: new Date(Date.parse(t2) + 700).toISOString(),
      });
      syncGoalDelegationWorkGrantInTx(copy.tx, {
        workspaceId: wsId,
        goalId: goalSessLossId,
        responsibleUserId: adminId,
        actor: { kind: 'user', id: adminId },
        authActor: {
          userId: adminId,
          kind: 'session',
          sessionId: sessForLoss,
          adminTokenId: tokA,
        },
        coreTx: core.tx,
        coreMode: 'server',
        commandAuditEventId: audSessLoss,
        commandRequestId: reqSessLoss,
        now: new Date(Date.parse(t2) + 700).toISOString(),
        mode: 'create',
        delegation: delSessLoss,
        credentialId: tokA,
      });
      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: tokAlt,
        tokenHash: 'c'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: new Date(Date.parse(t2) + 800).toISOString(),
        expiresAt: '2026-12-28T12:00:00.000Z',
      });
      expect(
        resolveSessionDeploymentAdminTokenIdInTx(core.tx, adminId, new Date(Date.parse(t2) + 900))
      ).toBe(tokAlt);
      const sessLossVerifyInput = {
        workspaceId: wsId,
        goalId: goalSessLossId,
        responsibleUserId: adminId,
        delegation: delSessLoss,
        nowMs: Date.parse(t2) + 950,
        coreTx: core.tx,
        coreMode: 'server' as const,
      };
      // Positive control immediately before deletion: identical grant, clock, and inputs succeed while sessForLoss is live and tokAlt is selected.
      expect(verifyGoalDelegationWorkGrantInTx(copy.tx, sessLossVerifyInput)).toBe(true);
      core.tx.run(`DELETE FROM session WHERE id = ?`, sessForLoss);
      expect(verifyGoalDelegationWorkGrantInTx(copy.tx, sessLossVerifyInput)).toBe(false);
      // Unrelated grant bound to live sessA + tokA remains valid while sessForLoss is ended.
      expect(
        verifyGoalDelegationWorkGrantInTx(copy.tx, {
          workspaceId: wsId,
          goalId,
          responsibleUserId: adminId,
          delegation: del,
          nowMs: Date.parse(t2) + 950,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(true);

      // (b) Revoking original tokA ends goalId's grant despite usable sessA and tokAlt, and
      // reissuing a new server-admin token cannot revive the old grant.
      revokeOpenKitAccessTokenRecordInTx(core.tx, tokA, new Date(Date.parse(t2) + 1_000));
      expect(
        verifyGoalDelegationWorkGrantInTx(copy.tx, {
          workspaceId: wsId,
          goalId,
          responsibleUserId: adminId,
          delegation: del,
          nowMs: Date.parse(t2) + 1_500,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(false);
      const tokReissued = allocateEntityId('tok');
      insertOpenKitAccessTokenRecordInTx(core.tx, {
        tokenId: tokReissued,
        tokenHash: 'd'.repeat(64),
        ownerUserId: adminId,
        scope: 'server-admin',
        workspaceIds: [],
        issuerRef: null,
        issuedAt: new Date(Date.parse(t2) + 1_800).toISOString(),
        expiresAt: '2026-12-28T12:00:00.000Z',
      });
      expect(
        setDefaultServerAdminTokenIdInTx(
          core.tx,
          adminId,
          tokReissued,
          new Date(Date.parse(t2) + 1_900)
        )
      ).toBe(true);
      expect(
        verifyGoalDelegationWorkGrantInTx(copy.tx, {
          workspaceId: wsId,
          goalId,
          responsibleUserId: adminId,
          delegation: del,
          nowMs: Date.parse(t2) + 2_000,
          coreTx: core.tx,
          coreMode: 'server',
        })
      ).toBe(false);

      // Overlapping grant_id in replaced DB with different authority_kind refuses restore!
      appendAuditEvent(
        replaced.tx,
        prepareAuditEvent({
          auditEventId: audId,
          workspaceId: wsId,
          actor: { kind: 'user', id: adminId },
          resource: goalId,
          requestId: reqId,
          category: 'command',
          action: 'goal.create',
          outcome: 'succeeded',
          summary: 'Goal command recorded.',
          now: new Date(t1),
          occurredAt: new Date(t1),
        })
      );
      activateWorkPolicyStatementInTx(replaced.tx, {
        grantId: audId,
        statementId: del.id,
        statementDigest: inspectWorkPolicyStatementHistoryInTx(copy.tx, audId)!.statement
          .statementDigest,
        anchorKind: 'goal',
        anchorId: goalId,
        author: { kind: 'user', id: adminId },
        responsibleUserId: adminId,
        effect: 'allow',
        authority: { kind: 'administrator-access-token', credentialId: tokA },
        createdAt: t1,
        subjects: [{ kind: 'agent', id: 'worker-agent' }],
        actions: ['goal.task.run'],
        resources: [{ kind: 'container', id: `workspace:${wsId}:goal:${goalId}` }],
      });
      expect(() => restorePolicyHistoryInTx(copy.tx, replaced.tx, { mode: 'restore' })).toThrow();
    } finally {
      core.db.close();
      copy.db.close();
      replaced.db.close();
    }
  });
});
