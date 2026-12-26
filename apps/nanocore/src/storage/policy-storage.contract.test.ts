/**
 * Tier 1 Policy contract tests on the shared off-Main storage path (`storage-operations/policy.ts`).
 *
 * Proves on real migrated Core, Workspace, and User SQLite databases through `CoreStorageClient`:
 * 1. Permission decisions commit atomically with their linked `audit_events` row across `core`,
 *    `workspace`, and `user` scopes.
 * 2. Finite-use Policy statements serialize inside the write transaction and refuse exhaustion
 *    with zero partial writes, matching `readPolicyStatementUseCountOffMain`.
 * 3. Caller-authorized Policy reads enforce admin/member rights immediately (including immediate
 *    refusal after Workspace member removal, archived readability, and deleted closure).
 * 4. Boot policy self-check decisions are idempotent for matching runs and refuse contradictory
 *    records with `recovery_required`.
 * 5. Unwired Gate claim/finish (`applyResourcePolicyRequest`) refuses fail-closed with 503.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId, type PolicyDocumentV1, PolicyDocumentV1Schema } from '@openkit/protocol';
import { policyDigest } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordServerAuditEvent, recordUserAuditEvent } from '../audit-events.js';
import { listUsableDeploymentAdminsOffMain } from '../auth/identity-storage.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { loadBootPolicyKernel } from '../bootstrap/policy.js';
import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import {
  compileServerPolicy,
  EMPTY_COMPILED_SERVER_POLICY,
  readAdmittedPolicyDocumentOffMain,
  readAdmittedServerPolicy,
  registerLoadedServerPolicy,
  runWithAdmittedPolicySnapshot,
} from '../policy/admitted-document.js';
import { preparePolicyConfiguration } from '../policy/configuration.js';
import { PolicyInterception } from '../policy/interception.js';
import {
  authorizedWorkspaceSet,
  authorizeWorkspace,
  currentWorkspaceAuthority,
  evaluateProductAuthorization,
  isCanonicalUserActive,
  isCanonicalUserOperationAuthorized,
  isCurrentDeploymentAdministrator,
} from '../policy/operation-authorizer.js';
import {
  listServerPermissionDecisionsOffMain,
  listWorkspacePermissionDecisionsOffMain,
  readPolicyStatementUseCountOffMain,
  recordBootPolicySelfCheckDecisions,
  recordProductPermissionDecision,
} from '../policy/permission-decisions.js';
import { policyCopy } from '../policy/policy-copy.js';
import { readPermissionDecisionRowV1 } from '../policy/retained-records-v1.js';
import {
  currentWorkerLineageWorkspaceAuthority,
  type SchedulerAdmissionAuthorityRecord,
  selectorForSchedulerAdmission,
} from '../policy/worker-lineage-authorizer.js';
import { configureOwnedSqlite } from './control-store-config.js';
import { shutdownAllCoreStorageClients, shutdownCoreStorageClient } from './core-write-entry.js';
import { bindWorkspaceSqlite, openCoreDb, openUserDb, openWorkspaceDb, type UserDb } from './db.js';
import { userDbPath, workspaceGenerationPath } from './fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations, applyScopedMigrations } from './migrate.js';

const roots: string[] = [];
const handles: Database.Database[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const sqlite of handles.splice(0)) {
    if (sqlite.open) sqlite.close();
  }
  await shutdownAllCoreStorageClients();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function setupCoreWithUserAndWorkspace(prefix: string) {
  const dataRoot = createRoot(prefix);
  cleanups.push(registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY));
  const coreDb = openCoreDb(dataRoot);
  handles.push(coreDb.sqlite);
  applyMigrations(coreDb);

  const ownerUserId = allocateEntityId('usr');
  const memberUserId = allocateEntityId('usr');
  const outsiderUserId = allocateEntityId('usr');
  const workspaceId = allocateEntityId('ws');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  for (const [id, name, email] of [
    [ownerUserId, 'Owner', 'owner@example.test'],
    [memberUserId, 'Member', 'member@example.test'],
    [outsiderUserId, 'Outsider', 'outsider@example.test'],
  ] as const) {
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, image, created_at, updated_at, kind, status
        ) VALUES (?, ?, ?, 1, NULL, ?, ?, 'human', 'active')`
      )
      .run(id, name, email, nowMs, nowMs);
  }

  coreDb.sqlite
    .prepare(
      `INSERT INTO workspace_registry (
        workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
        delete_after, revision, created_at, updated_at
      ) VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
    )
    .run(workspaceId, ownerUserId, nowIso, nowIso);

  const wsPath = workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
  mkdirSync(dirname(wsPath), { recursive: true });
  const wsSqlite = new Database(wsPath);
  handles.push(wsSqlite);
  configureOwnedSqlite(wsSqlite);
  applyNativeScopeMigrations(wsSqlite, 'workspace');
  wsSqlite
    .prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, 1, 1, '{"kind":"general"}')`
    )
    .run(workspaceId);
  for (const uid of [ownerUserId, memberUserId]) {
    wsSqlite
      .prepare(
        `INSERT INTO workspace_members (
          workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
        ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
      )
      .run(workspaceId, uid, nowIso, nowIso, nowIso);
  }

  const uPath = userDbPath(dataRoot, ownerUserId);
  mkdirSync(dirname(uPath), { recursive: true });
  const userSqlite = new Database(uPath);
  handles.push(userSqlite);
  configureOwnedSqlite(userSqlite);
  applyNativeScopeMigrations(userSqlite, 'user');
  const userDb: UserDb = {
    scope: 'user',
    sqlite: userSqlite,
    dataRoot,
    userId: ownerUserId,
  };

  return {
    dataRoot,
    coreDb,
    workspaceDb: bindWorkspaceSqlite(wsSqlite, dataRoot, workspaceId),
    userDb,
    workspaceId,
    ownerUserId,
    memberUserId,
    outsiderUserId,
  };
}

describe('Policy Tier 1 storage contracts', () => {
  it('commits permission decisions atomically with linked audits across core, workspace, and user scopes', async () => {
    const { coreDb, workspaceDb, userDb, workspaceId, ownerUserId } = setupCoreWithUserAndWorkspace(
      'openkit-pol-contract-atomic-'
    );

    const serverDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      coreDb,
      decisionId: serverDecisionId,
      ownerScope: 'server',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-server-1',
      subjectSummary: { kind: 'user', id: ownerUserId },
      action: 'workspace.configure',
      resourceSummary: { kind: 'policy' },
      contextSummary: { operation: 'policy.write' },
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'policy.write@decide',
      auditActor: { kind: 'user', id: ownerUserId },
    });

    const wsDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: wsDecisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-ws-1',
      subjectSummary: { kind: 'user', id: ownerUserId },
      action: 'workspace.write',
      resourceSummary: { kind: 'workspace', workspaceId },
      contextSummary: { operation: 'workspace.write' },
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'workspace.write@decide',
      auditActor: { kind: 'user', id: ownerUserId },
    });

    const userDecisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      userDb,
      decisionId: userDecisionId,
      ownerScope: 'user',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-user-1',
      subjectSummary: { kind: 'user', id: ownerUserId },
      action: 'memory.write',
      resourceSummary: { kind: 'user', userId: ownerUserId },
      contextSummary: { operation: 'memory.write' },
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'memory.write@decide',
      auditActor: { kind: 'user', id: ownerUserId },
    });

    for (const [sqlite, decisionId] of [
      [coreDb.sqlite, serverDecisionId],
      [workspaceDb.sqlite, wsDecisionId],
      [userDb.sqlite, userDecisionId],
    ] as const) {
      const pdRow = sqlite
        .prepare(
          'SELECT decision_id, audit_event_id FROM permission_decisions WHERE decision_id = ?'
        )
        .get(decisionId) as { decision_id: string; audit_event_id: string } | undefined;
      expect(pdRow?.decision_id).toBe(decisionId);
      expect(pdRow?.audit_event_id).toBeTruthy();

      const audRow = sqlite
        .prepare(
          'SELECT audit_event_id, permission_decision_id, action FROM audit_events WHERE audit_event_id = ?'
        )
        .get(pdRow!.audit_event_id) as
        | { audit_event_id: string; permission_decision_id: string; action: string }
        | undefined;
      expect(audRow).toEqual({
        audit_event_id: pdRow!.audit_event_id,
        permission_decision_id: decisionId,
        action: 'permission.decision',
      });
    }

    // Supplying a fresh preallocated auditEventId still records the linked audit atomically (Policy A2).
    const preallocatedDecisionId = allocateEntityId('pd');
    const preallocatedAuditId = allocateEntityId('aud');
    await recordProductPermissionDecision({
      coreDb,
      decisionId: preallocatedDecisionId,
      auditEventId: preallocatedAuditId,
      ownerScope: 'server',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-server-prealloc',
      subjectSummary: { kind: 'user', id: ownerUserId },
      action: 'workspace.configure',
      resourceSummary: { kind: 'policy' },
      contextSummary: { operation: 'policy.write' },
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'policy.write@decide',
      auditActor: { kind: 'user', id: ownerUserId },
    });
    const linkedAudit = coreDb.sqlite
      .prepare(
        'SELECT audit_event_id, permission_decision_id, action FROM audit_events WHERE audit_event_id = ?'
      )
      .get(preallocatedAuditId) as
      | { audit_event_id: string; permission_decision_id: string; action: string }
      | undefined;
    expect(linkedAudit).toEqual({
      audit_event_id: preallocatedAuditId,
      permission_decision_id: preallocatedDecisionId,
      action: 'permission.decision',
    });

    // Reusing an existing auditEventId linked to a different decision refuses with 409 conflict without committing.
    const conflictingDecisionId = allocateEntityId('pd');
    await expect(
      recordProductPermissionDecision({
        coreDb,
        decisionId: conflictingDecisionId,
        auditEventId: preallocatedAuditId,
        ownerScope: 'server',
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: 'snap-server-conflict',
        subjectSummary: { kind: 'user', id: ownerUserId },
        action: 'workspace.configure',
        resourceSummary: { kind: 'policy' },
        contextSummary: { operation: 'policy.write' },
        result: 'allow',
        reasonCode: 'granted',
        enforcementPoint: 'policy.write@decide',
        auditActor: { kind: 'user', id: ownerUserId },
      })
    ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(
      coreDb.sqlite
        .prepare('SELECT 1 FROM permission_decisions WHERE decision_id = ?')
        .get(conflictingDecisionId)
    ).toBeUndefined();
  });

  it('enforces finite-use Policy statement limits atomically and counts uses off-Main across scopes', async () => {
    const { dataRoot, workspaceDb, userDb, workspaceId, ownerUserId } =
      setupCoreWithUserAndWorkspace('openkit-pol-contract-uses-');

    const statementRef = {
      id: 'stmt.finite.1',
      digest: policyDigest({ id: 'stmt.finite.1', limit: 2 }),
    };

    const recordWorkspaceUse = () =>
      recordProductPermissionDecision({
        workspaceDb,
        decisionId: allocateEntityId('pd'),
        ownerScope: 'workspace',
        workspaceId,
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: policyDigest({ schemaVersion: 1, statements: [] }),
        subjectSummary: { principal: { kind: 'human', id: ownerUserId } },
        action: 'workspace.write',
        resourceSummary: { kind: 'workspace', workspaceId },
        contextSummary: { operation: 'memory.write' },
        result: 'allow',
        reasonCode: 'granted',
        enforcementPoint: 'memory.write@decide',
        mediation: {
          operation: 'memory.write',
          stage: 'decide',
          proposalDigest: policyDigest({ op: 'memory.write' }),
          authorizationRevision: policyDigest({ rev: 1 }),
          subject: {
            principal: { kind: 'human', id: ownerUserId },
            onBehalfOf: null,
            actor: { kind: 'user', id: ownerUserId },
            process: null,
            credentialKind: 'session',
            responsibleHumanId: ownerUserId,
          },
          role: 'final',
          kernel: { effect: 'allow', reason: 'granted' },
          invocations: [],
          consumedStatements: [statementRef],
        },
        uses: [{ statement: statementRef, limit: 2 }],
        auditActor: { kind: 'user', id: ownerUserId },
      });

    await recordWorkspaceUse();
    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'workspace', workspaceId },
        statementRef
      )
    ).toBe(1);

    await recordWorkspaceUse();
    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'workspace', workspaceId },
        statementRef
      )
    ).toBe(2);

    // Third attempt exceeds limit=2 and is refused cleanly without writing a 3rd row.
    await expect(recordWorkspaceUse()).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'workspace', workspaceId },
        statementRef
      )
    ).toBe(2);

    // User-scope policy participant audit writes off-Main through Entry's shared audit.record op.
    await recordUserAuditEvent(dataRoot, ownerUserId, {
      actor: { kind: 'user', id: ownerUserId },
      category: 'system',
      action: 'policy.participant',
      outcome: 'succeeded',
      summary: 'Policy participant obs-1: completed.',
    });
    const userAudit = userDb.sqlite
      .prepare("SELECT action, outcome FROM audit_events WHERE action = 'policy.participant'")
      .get() as { action: string; outcome: string } | undefined;
    expect(userAudit).toEqual({ action: 'policy.participant', outcome: 'succeeded' });
    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'user', userId: ownerUserId },
        statementRef
      )
    ).toBe(0);
  });

  it('enforces current caller rights on off-Main Policy reads and handles member removal / archive / delete', async () => {
    const {
      dataRoot,
      coreDb,
      workspaceDb,
      workspaceId,
      ownerUserId,
      memberUserId,
      outsiderUserId,
    } = setupCoreWithUserAndWorkspace('openkit-pol-contract-auth-');

    await recordProductPermissionDecision({
      coreDb,
      decisionId: allocateEntityId('pd'),
      ownerScope: 'server',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-1',
      subjectSummary: { id: ownerUserId },
      action: 'workspace.configure',
      resourceSummary: { kind: 'policy' },
      contextSummary: { operation: 'policy.write' },
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'policy.write@decide',
    });

    await recordProductPermissionDecision({
      workspaceDb,
      decisionId: allocateEntityId('pd'),
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-ws',
      subjectSummary: { id: memberUserId },
      action: 'workspace.read',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'workspace.read@decide',
    });

    // Server Policy list: non-admin refused, admin admitted.
    await expect(
      listServerPermissionDecisionsOffMain(dataRoot, {
        kind: 'user',
        userId: memberUserId,
        isDeploymentAdministrator: false,
      })
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    const serverRows = await listServerPermissionDecisionsOffMain(dataRoot, {
      kind: 'user',
      userId: ownerUserId,
      isDeploymentAdministrator: true,
    });
    expect(serverRows).toHaveLength(1);

    // Workspace Policy list: outsider refused, active member admitted.
    await expect(
      listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, {
        kind: 'user',
        userId: outsiderUserId,
        isDeploymentAdministrator: false,
      })
    ).rejects.toMatchObject({ code: WORKSPACE_ACCESS_DENIED.code, status: 403 });

    const memberRows = await listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, {
      kind: 'user',
      userId: memberUserId,
      isDeploymentAdministrator: false,
    });
    expect(memberRows).toHaveLength(1);

    // Remove the member -> the very next Workspace Policy read refuses immediately.
    workspaceDb.sqlite
      .prepare(
        `UPDATE workspace_members
         SET status = 'removed', removed_at = ?, revision = revision + 1, updated_at = ?
         WHERE workspace_id = ? AND user_id = ?`
      )
      .run(new Date().toISOString(), new Date().toISOString(), workspaceId, memberUserId);

    await expect(
      listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, {
        kind: 'user',
        userId: memberUserId,
        isDeploymentAdministrator: false,
      })
    ).rejects.toMatchObject({ code: WORKSPACE_ACCESS_DENIED.code, status: 403 });

    // Archived Workspace stays readable for active members.
    coreDb.sqlite
      .prepare(`UPDATE workspace_registry SET lifecycle_state = 'archived' WHERE workspace_id = ?`)
      .run(workspaceId);
    const archivedRows = await listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, {
      kind: 'user',
      userId: ownerUserId,
      isDeploymentAdministrator: false,
    });
    expect(archivedRows).toHaveLength(1);

    // Deleted Workspace fails closed immediately.
    coreDb.sqlite
      .prepare(
        `UPDATE workspace_registry
         SET status = 'deleted', lifecycle_state = 'deleted', active_db_generation = NULL
         WHERE workspace_id = ?`
      )
      .run(workspaceId);
    await expect(
      listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, {
        kind: 'user',
        userId: ownerUserId,
        isDeploymentAdministrator: false,
      })
    ).rejects.toThrow();
  });

  it('fails the list of a Workspace in one same way, whichever part of a decision is damaged', async () => {
    const { dataRoot, workspaceDb, workspaceId, memberUserId } = setupCoreWithUserAndWorkspace(
      'openkit-pol-contract-damaged-'
    );
    const decisionId = allocateEntityId('pd');
    await recordProductPermissionDecision({
      workspaceDb,
      decisionId,
      ownerScope: 'workspace',
      workspaceId,
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: 'snap-ws',
      subjectSummary: { id: memberUserId },
      action: 'workspace.read',
      resourceSummary: { workspaceId },
      contextSummary: {},
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'workspace.read@decide',
    });
    const list = () =>
      listWorkspacePermissionDecisionsOffMain(dataRoot, workspaceId, {
        kind: 'user',
        userId: memberUserId,
        isDeploymentAdministrator: false,
      });
    // The Thread of a decision is read from its context and subject before the whole record is checked.
    for (const column of [
      'context_summary_json',
      'subject_summary_json',
      'resource_summary_json',
    ]) {
      workspaceDb.sqlite
        .prepare(`UPDATE permission_decisions SET ${column} = '{' WHERE decision_id = ?`)
        .run(decisionId);
      await expect(list(), column).rejects.toMatchObject({
        name: 'ControlStoreWorkerError',
        code: 'sql-failed',
        commit: 'not-committed',
      });
      workspaceDb.sqlite
        .prepare(`UPDATE permission_decisions SET ${column} = '{}' WHERE decision_id = ?`)
        .run(decisionId);
      expect(await list(), column).toHaveLength(1);
    }
  });

  it('keeps boot policy self-check idempotent and refuses contradictory state with recovery_required', async () => {
    const { coreDb } = setupCoreWithUserAndWorkspace('openkit-pol-contract-boot-');
    const kernel = loadBootPolicyKernel();
    const bootId = 'boot-contract-1';

    await recordBootPolicySelfCheckDecisions({
      coreDb,
      bootId,
      kernel,
      now: new Date('2026-12-22T00:00:00.000Z'),
    });
    // Exact replay is idempotent.
    await recordBootPolicySelfCheckDecisions({
      coreDb,
      bootId,
      kernel,
      now: new Date('2026-12-22T00:00:00.000Z'),
    });

    const rows = coreDb.sqlite
      .prepare(
        `SELECT decision_id, action, audit_event_id FROM permission_decisions
         WHERE enforcement_point = 'boot.policy.self_check'`
      )
      .all() as Array<{ decision_id: string; action: string; audit_event_id: string }>;
    expect(rows).toHaveLength(2);

    // Hand-edit one row's policy_snapshot_id -> replay refuses with recovery_required.
    coreDb.sqlite
      .prepare('UPDATE permission_decisions SET policy_snapshot_id = ? WHERE decision_id = ?')
      .run('hand-edited-snapshot-mismatch', rows[0]!.decision_id);
    await expect(
      recordBootPolicySelfCheckDecisions({ coreDb, bootId, kernel })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('decides serving authorization from { dataRoot } snapshots only and throws typed 503 when absent', async () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId, memberUserId } =
      setupCoreWithUserAndWorkspace('openkit-pol-contract-auth-');
    const ownerOnly = { dataRoot };
    const memberActor = { kind: 'session' as const, userId: memberUserId };
    const localActor = { kind: 'local' as const, userId: ownerUserId };

    // Without a loaded snapshot, every serving authorizer helper fails closed with 503 (no SQLite fallback).
    for (const run of [
      () => isCanonicalUserActive(ownerOnly, memberUserId),
      () => isCurrentDeploymentAdministrator(ownerOnly, memberActor),
      () =>
        authorizeWorkspace(ownerOnly, memberActor, workspaceId, {
          mutating: false,
          policyOperation: 'workspace.read',
        }),
      () =>
        authorizedWorkspaceSet(ownerOnly, memberActor, {
          mutating: false,
          policyOperation: 'workspace.read',
        }),
    ]) {
      expect(run).toThrow(OperationError);
      try {
        run();
      } catch (error) {
        expect(error).toMatchObject({ code: 'authority_snapshot_unavailable', status: 503 });
      }
    }

    // Mode 'none' serves user/server operations with { dataRoot } only, and throws 503 for Workspace queries.
    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'none', actor: localActor }, () => {
      expect(isCanonicalUserActive(ownerOnly, ownerUserId)).toBe(true);
      expect(isCurrentDeploymentAdministrator(ownerOnly, localActor)).toBe(true);
      const serverDecision = evaluateProductAuthorization(
        ownerOnly,
        localActor,
        { kind: 'server' },
        'workspace.configure',
        true
      );
      expect(serverDecision.effect).toBe('allow');
      expect(() =>
        authorizeWorkspace(ownerOnly, localActor, workspaceId, {
          mutating: false,
          policyOperation: 'workspace.read',
        })
      ).toThrow(OperationError);

      // Missing Server Policy in the loaded snapshot must fail closed with typed 503, never null/allow.
      runWithAdmittedPolicySnapshot({ dataRoot, admittedRevisions: new Set(), writes: 0 }, () => {
        expect(() => readAdmittedServerPolicy(ownerOnly)).toThrow(
          expect.objectContaining({ code: 'policy_admission_unavailable', status: 503 })
        );
        expect(() =>
          evaluateProductAuthorization(
            ownerOnly,
            localActor,
            { kind: 'server' },
            'workspace.configure',
            true
          )
        ).toThrow(expect.objectContaining({ code: 'policy_admission_unavailable', status: 503 }));
      });

      // Unadmitted or unreadable Server Policy fails closed with typed 503 across all 4 evaluators.
      const unadmittedPolicy = compileServerPolicy({
        schemaVersion: 1,
        statements: [
          {
            id: 'unadmitted-prohibit',
            kind: 'permission',
            state: 'active',
            effect: 'prohibit',
            grant: { kind: 'ordinary' },
            author: { kind: 'human', id: ownerUserId },
            authority: { kind: 'human', userId: ownerUserId },
            authoredAt: new Date().toISOString(),
            scope: {
              subjects: [{ kind: 'human', id: ownerUserId }],
              actions: ['workspace.read'],
              resources: [
                {
                  kind: 'container',
                  container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
                },
              ],
            },
            lifetime: {
              anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
            },
          },
        ],
      });
      const invalidPolicy = compileServerPolicy({ schemaVersion: 999, statements: 'bad' });
      for (const broken of [unadmittedPolicy, invalidPolicy]) {
        runWithAdmittedPolicySnapshot(
          { dataRoot, admittedRevisions: new Set(), writes: 0, serverPolicy: broken },
          () => {
            const expected503 = expect.objectContaining({
              code: 'policy_admission_unavailable',
              status: 503,
            });
            expect(() =>
              evaluateProductAuthorization(
                ownerOnly,
                localActor,
                { kind: 'server' },
                'workspace.configure',
                true
              )
            ).toThrow(expected503);
            expect(() =>
              isCanonicalUserOperationAuthorized(ownerOnly, localActor, 'api.call', false)
            ).toThrow(expected503);
          }
        );
      }
    });

    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'all', actor: localActor }, () => {
      const unadmittedPolicy = compileServerPolicy({
        schemaVersion: 1,
        statements: [
          {
            id: 'unadmitted-ws-prohibit',
            kind: 'permission',
            state: 'active',
            effect: 'prohibit',
            grant: { kind: 'ordinary' },
            author: { kind: 'human', id: ownerUserId },
            authority: { kind: 'human', userId: ownerUserId },
            authoredAt: new Date().toISOString(),
            scope: {
              subjects: [{ kind: 'human', id: ownerUserId }],
              actions: ['workspace.read'],
              resources: [
                {
                  kind: 'container',
                  container: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
                },
              ],
            },
            lifetime: {
              anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
            },
          },
        ],
      });
      const invalidPolicy = compileServerPolicy({ schemaVersion: 999, statements: 'bad' });
      for (const broken of [unadmittedPolicy, invalidPolicy]) {
        runWithAdmittedPolicySnapshot(
          { dataRoot, admittedRevisions: new Set(), writes: 0, serverPolicy: broken },
          () => {
            const expected503 = expect.objectContaining({
              code: 'policy_admission_unavailable',
              status: 503,
            });
            expect(() =>
              authorizeWorkspace(ownerOnly, localActor, workspaceId, {
                mutating: false,
                policyOperation: 'workspace.read',
              })
            ).toThrow(expected503);
            expect(() =>
              currentWorkspaceAuthority(
                ownerOnly,
                workspaceId,
                { kind: 'user', id: ownerUserId },
                'workspace.read',
                true,
                localActor
              )
            ).toThrow(expected503);
          }
        );
      }
    });

    // Unregistered dataRoot (no loaded RuntimeConfigManager) must fail closed with typed 503, never read disk.
    for (const cleanup of cleanups.splice(0)) cleanup();
    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'all', actor: localActor }, () => {
      expect(() =>
        evaluateProductAuthorization(
          ownerOnly,
          localActor,
          { kind: 'server' },
          'workspace.configure',
          true
        )
      ).toThrow(expect.objectContaining({ code: 'policy_admission_unavailable', status: 503 }));
    });
    cleanups.push(registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY));

    // Usable administrator counting excludes local users in server mode and excludes admins without an active personal Workspace.
    const localOnlyUserId = allocateEntityId('usr');
    const localPersonalWsId = allocateEntityId('ws');
    const localNowMs = Date.now();
    const localNowIso = new Date(localNowMs).toISOString();
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
          id, display_name, email, email_verified, image, created_at, updated_at, kind, status
        ) VALUES (?, 'Local', 'local@example.test', 1, NULL, ?, ?, 'local', 'active')`
      )
      .run(localOnlyUserId, localNowMs, localNowMs);
    expect(await listUsableDeploymentAdminsOffMain(dataRoot, { serverMode: false })).toEqual([]);
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_registry (
          workspace_id, owner_user_id, status, lifecycle_state, active_db_generation,
          delete_after, revision, created_at, updated_at
        ) VALUES (?, ?, 'active', 'active', 1, 0, 1, ?, ?)`
      )
      .run(localPersonalWsId, localOnlyUserId, localNowIso, localNowIso);
    coreDb.sqlite
      .prepare('UPDATE users SET personal_workspace_id = ? WHERE id = ?')
      .run(localPersonalWsId, localOnlyUserId);
    expect(await listUsableDeploymentAdminsOffMain(dataRoot, { serverMode: false })).toEqual([
      { userId: localOnlyUserId, personalWorkspaceId: localPersonalWsId },
    ]);
    expect(await listUsableDeploymentAdminsOffMain(dataRoot, { serverMode: true })).toEqual([]);

    // Mode 'all' decides authorizedWorkspaceSet without a lifecycle port and excludes deleteAfter/restoring/deleted Workspaces.
    const restoringWsId = allocateEntityId('ws');
    const deletingWsId = allocateEntityId('ws');
    const nowIso = new Date().toISOString();
    coreDb.sqlite
      .prepare(
        `INSERT INTO workspace_registry (
          workspace_id, owner_user_id, status, lifecycle_state, active_db_generation, delete_after, revision, created_at, updated_at
        ) VALUES
          (?, ?, 'active', 'restoring', NULL, 0, 1, ?, ?),
          (?, ?, 'active', 'archiving', 1, 1, 1, ?, ?)`
      )
      .run(restoringWsId, ownerUserId, nowIso, nowIso, deletingWsId, ownerUserId, nowIso, nowIso);

    await withWorkerWorkspaceMembership(
      ownerOnly,
      { mode: 'all', actor: memberActor, memberUserIds: [memberUserId] },
      () => {
        expect(
          authorizedWorkspaceSet(ownerOnly, memberActor, {
            mutating: false,
            policyOperation: 'workspace.read',
          })
        ).toEqual([workspaceId]);
        expect(
          authorizeWorkspace(ownerOnly, memberActor, workspaceId, {
            mutating: false,
            policyOperation: 'workspace.read',
          })
        ).toEqual({ workspaceId, isOwner: false });
      }
    );

    // Worker-entry authorizer takes pre-loaded admission record and reads token strictly from the loaded snapshot.
    const tokenId = allocateEntityId('tok');
    coreDb.sqlite
      .prepare(
        `INSERT INTO openkit_access_tokens (
          token_id, token_hash, owner_user_id, scope, schema_version, workspace_ids_json,
          status, issued_at, expires_at
        ) VALUES (?, ?, ?, 'workspace', 1, ?, 'active', ?, ?)`
      )
      .run(
        tokenId,
        'hash-worker-token-test',
        memberUserId,
        JSON.stringify([workspaceId]),
        nowIso,
        new Date(Date.now() + 3_600_000).toISOString()
      );
    const triggerActor = { kind: 'user' as const, id: memberUserId };
    const admission: SchedulerAdmissionAuthorityRecord = {
      workspaceId,
      threadId: allocateEntityId('th'),
      turnId: allocateEntityId('tu'),
      triggerActor,
      serverAdminTokenId: null,
      credentialRef: { kind: 'token', id: tokenId },
    };

    // Without a loaded snapshot, Worker-entry authorizer throws typed 503 (never reads SQLite).
    expect(() =>
      currentWorkerLineageWorkspaceAuthority(
        ownerOnly,
        admission,
        triggerActor,
        'workspace.read',
        true
      )
    ).toThrow(OperationError);

    // With snapshot loaded via selectorForSchedulerAdmission, active token authorizes from { dataRoot } only.
    await withWorkerWorkspaceMembership(ownerOnly, selectorForSchedulerAdmission(admission), () => {
      expect(
        currentWorkerLineageWorkspaceAuthority(
          ownerOnly,
          admission,
          triggerActor,
          'workspace.read',
          true
        )
      ).toBe('member');
    });

    // Unknown token recorded in queriedTokenIds denies cleanly (null) instead of 503.
    const missingAdmission: SchedulerAdmissionAuthorityRecord = {
      ...admission,
      credentialRef: { kind: 'token', id: allocateEntityId('tok') },
    };
    await withWorkerWorkspaceMembership(
      ownerOnly,
      selectorForSchedulerAdmission(missingAdmission),
      () => {
        expect(
          currentWorkerLineageWorkspaceAuthority(
            ownerOnly,
            missingAdmission,
            triggerActor,
            'workspace.read',
            true
          )
        ).toBeNull();
      }
    );

    // Revoking the token causes immediate denial on the next snapshot load.
    coreDb.sqlite
      .prepare(
        `UPDATE openkit_access_tokens SET status = 'revoked', revoked_at = ? WHERE token_id = ?`
      )
      .run(nowIso, tokenId);
    await withWorkerWorkspaceMembership(ownerOnly, selectorForSchedulerAdmission(admission), () => {
      expect(
        currentWorkerLineageWorkspaceAuthority(
          ownerOnly,
          admission,
          triggerActor,
          'workspace.read',
          true
        )
      ).toBeNull();
    });
  });

  it('enforces admitted Policy revision identically across owner shapes with zero Main SQLite reads and loads shadow evidence off Main', async () => {
    const { dataRoot, coreDb, workspaceDb, workspaceId, ownerUserId } =
      setupCoreWithUserAndWorkspace('openkit-pol-contract-admitted-');
    // Match a local baseline deployment where the active owner is a local User.
    coreDb.sqlite.prepare("UPDATE users SET kind = 'local' WHERE id = ?").run(ownerUserId);
    const ownerOnly = { dataRoot };
    const localActor = { kind: 'local' as const, userId: ownerUserId };
    const threadId = allocateEntityId('th');
    const nowIso = '2026-12-22T00:00:00.000Z';

    const threadStore = {
      getThread: () => ({
        id: threadId,
        owner: { kind: 'workspace' as const, workspaceId },
        name: 'Private owner thread',
        preview: '',
        entryPath: 'conversation' as const,
        status: 'active' as const,
        visibility: 'private' as const,
        privateOwnerUserId: ownerUserId,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    };

    const ownerDirectPolicy = {
      schemaVersion: 1 as const,
      statements: [
        {
          id: 'context-preset.owner-direct',
          kind: 'permission' as const,
          state: 'active' as const,
          effect: 'allow' as const,
          grant: { kind: 'ordinary' as const },
          author: { kind: 'human' as const, id: ownerUserId },
          authority: { kind: 'human' as const, userId: ownerUserId },
          authoredAt: nowIso,
          scope: {
            subjects: [{ kind: 'human' as const, id: ownerUserId }],
            actions: ['workspace.configure' as const],
            resources: [
              {
                kind: 'container' as const,
                container: {
                  owner: { kind: 'server' as const },
                  kind: 'context-preset' as const,
                  id: 'owner-direct',
                },
              },
            ],
          },
          lifetime: {
            anchor: { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' },
          },
        },
      ],
    };

    const exposureSwitchPolicy = {
      schemaVersion: 1 as const,
      statements: [
        {
          id: 'route-group-switch.channel',
          kind: 'permission' as const,
          state: 'active' as const,
          effect: 'prohibit' as const,
          grant: { kind: 'ordinary' as const },
          author: { kind: 'human' as const, id: ownerUserId },
          authority: { kind: 'human' as const, userId: ownerUserId },
          authoredAt: nowIso,
          scope: {
            subjects: [{ kind: 'human' as const, id: ownerUserId }],
            actions: ['workspace.configure' as const],
            resources: [
              {
                kind: 'container' as const,
                container: {
                  owner: { kind: 'server' as const },
                  kind: 'route-group-switch' as const,
                  id: 'channel',
                },
              },
            ],
          },
          lifetime: {
            anchor: { owner: { kind: 'server' as const }, kind: 'server' as const, id: 'server' },
          },
        },
      ],
    };
    const channelExposure = {
      kind: 'switchable' as const,
      owner: 'channel',
      group: 'channel',
    };

    const prepareSpy = vi.spyOn(coreDb.sqlite, 'prepare');
    const wsPrepareSpy = vi.spyOn(workspaceDb.sqlite, 'prepare');

    // 1. Outside any loaded snapshot, BOTH { dataRoot } and CoreDb fail closed with 503 (zero Main SQLite reads).
    const emptyPolicy = { schemaVersion: 1 as const, statements: [] };
    for (const owner of [ownerOnly, coreDb]) {
      for (const policy of [ownerDirectPolicy, emptyPolicy])
        expect(() =>
          PolicyInterception.isConversationAvailable({
            coreDb: owner,
            policy,
            store: threadStore,
            actor: localActor,
            workspaceId,
            threadId,
          })
        ).toThrow(expect.objectContaining({ status: 503 }));
      expect(() =>
        PolicyInterception.isExposureAvailable({
          coreDb: owner,
          policy: exposureSwitchPolicy,
          exposure: channelExposure,
        })
      ).toThrow(OperationError);
    }
    expect(prepareSpy).not.toHaveBeenCalled();

    // 2. Inside withWorkerWorkspaceMembership: with no statement and no recorded write the shipped defaults answer; with unadmitted statement BOTH throw identically.
    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'all', actor: localActor }, () => {
      for (const owner of [ownerOnly, coreDb]) {
        expect(
          PolicyInterception.isConversationAvailable({
            coreDb: owner,
            policy: emptyPolicy,
            store: threadStore,
            actor: localActor,
            workspaceId,
            threadId,
          })
        ).toBe(true);
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: owner,
            policy: { schemaVersion: 1, statements: [] },
            exposure: channelExposure,
          })
        ).toBe(true);
        expect(() =>
          PolicyInterception.isConversationAvailable({
            coreDb: owner,
            policy: ownerDirectPolicy,
            store: threadStore,
            actor: localActor,
            workspaceId,
            threadId,
          })
        ).toThrow('Loaded Policy revision has no admitted native Policy change.');
        expect(() =>
          PolicyInterception.isExposureAvailable({
            coreDb: owner,
            policy: exposureSwitchPolicy,
            exposure: channelExposure,
          })
        ).toThrow('Loaded Policy revision has no admitted native Policy change.');
      }
    });
    expect(prepareSpy).not.toHaveBeenCalled();

    // 3. Record matching server policy.write admissions through the registered worker.
    for (const doc of [ownerDirectPolicy, exposureSwitchPolicy]) {
      const admittedRevision = policyDigest(doc);
      const decisionId = allocateEntityId('pd');
      await recordProductPermissionDecision({
        coreDb,
        decisionId,
        ownerScope: 'server',
        policyEngineVersion: 'openkit-policy-kernel:v1',
        policySnapshotId: admittedRevision,
        subjectSummary: { kind: 'human', id: ownerUserId },
        action: 'workspace.configure',
        resourceSummary: { kind: 'policy-document', policyRevision: admittedRevision },
        contextSummary: { operation: 'policy.write' },
        result: 'allow',
        reasonCode: 'policy_write_admitted',
        enforcementPoint: 'administration.configuration.apply',
      });
      await recordServerAuditEvent(dataRoot, {
        action: 'policy.write',
        actor: { kind: 'user', id: ownerUserId },
        outcome: 'succeeded',
        permissionDecisionId: decisionId,
        resource: 'policy:server',
        summary: 'The write took effect.',
      });
    }

    // 4. Reload snapshot: BOTH { dataRoot } and CoreDb return admitted answers with ZERO Main SQLite prepares.
    prepareSpy.mockClear();
    wsPrepareSpy.mockClear();
    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'all', actor: localActor }, () => {
      for (const owner of [ownerOnly, coreDb]) {
        expect(
          PolicyInterception.isConversationAvailable({
            coreDb: owner,
            policy: ownerDirectPolicy,
            store: threadStore,
            actor: localActor,
            workspaceId,
            threadId,
          })
        ).toBe(true);
        // A write that took effect ends the shipped defaults, also when the Policy names no preset or is empty.
        for (const policy of [exposureSwitchPolicy, emptyPolicy])
          expect(
            PolicyInterception.isConversationAvailable({
              coreDb: owner,
              policy,
              store: threadStore,
              actor: localActor,
              workspaceId,
              threadId,
            })
          ).toBe(false);
        expect(
          PolicyInterception.isExposureAvailable({
            coreDb: owner,
            policy: exposureSwitchPolicy,
            exposure: channelExposure,
          })
        ).toBe(false);
      }
    });
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(wsPrepareSpy).not.toHaveBeenCalled();

    // 5. preparePolicyConfiguration runs async off Main with { dataRoot } only and automatically loads shadow evidence (B1).
    const mcpToolResource = {
      kind: 'mcp-tool' as const,
      workspaceId,
      serverId: 'issues',
      toolName: 'read',
    };
    const agentPrincipal = {
      id: 'reviewer-agent-principal',
      kind: 'agent-principal' as const,
      state: 'active' as const,
      author: { kind: 'human' as const, id: ownerUserId },
      authoredAt: nowIso,
      authority: { kind: 'human' as const, userId: ownerUserId },
      lifetime: {
        anchor: {
          owner: { kind: 'workspace' as const, workspaceId },
          kind: 'workspace' as const,
          id: workspaceId,
        },
      },
      agentId: 'reviewer-agent',
      creator: { kind: 'human' as const, id: ownerUserId },
      responsibleHumanId: ownerUserId,
      responsibility: { kind: 'human' as const, id: ownerUserId },
      scope: {
        subjects: [{ kind: 'agent' as const, id: 'reviewer-agent' }],
        actions: ['tool.use' as const],
        resources: [mcpToolResource],
      },
    };
    const participantVersion = policyDigest(agentPrincipal);
    const shadowBinding = {
      id: 'binding.shadow-gate-1',
      kind: 'binding' as const,
      state: 'shadow' as const,
      operation: 'mcp.call-tool',
      mode: 'gate' as const,
      stage: 'decide' as const,
      failure: 'escalate-to-human' as const,
      participant: { kind: 'agent' as const, id: 'reviewer-agent', version: participantVersion },
      author: { kind: 'human' as const, id: ownerUserId },
      authority: { kind: 'human' as const, userId: ownerUserId },
      authoredAt: nowIso,
      order: 0,
      timeoutMs: 5000,
      circuit: { failures: 3, recoveryAfterMs: 60_000 },
      scope: {
        subjects: [{ kind: 'human' as const, id: ownerUserId }],
        actions: ['tool.use' as const],
        resources: [mcpToolResource],
      },
      inputDisclosure: {
        subjects: [{ kind: 'human' as const, id: ownerUserId }],
        actions: ['tool.use' as const],
        resources: [mcpToolResource],
      },
      lifetime: {
        anchor: {
          owner: { kind: 'workspace' as const, workspaceId },
          kind: 'workspace' as const,
          id: workspaceId,
        },
      },
    };
    const currentShadowPolicy = {
      schemaVersion: 1 as const,
      statements: [agentPrincipal, shadowBinding],
    };
    const proposedActivePolicy = {
      schemaVersion: 1 as const,
      statements: [agentPrincipal, { ...shadowBinding, state: 'active' as const }],
    };
    const serverConfigJson = JSON.stringify({
      schemaVersion: 1,
      policy: { mediation: currentShadowPolicy },
    });
    const fakeFiles = {
      readFile: () => ({
        file: {
          id: 'server.jsonc',
          kind: 'server' as const,
          path: 'server.jsonc',
          revision: 'rev-1',
        },
        content: serverConfigJson,
      }),
      validate: () => ({
        valid: true,
        plan: {
          warnings: [],
          requiresRestart: [],
          restartRequired: false,
          changes: [],
          effectiveConfig: {},
        },
      }),
    };

    prepareSpy.mockClear();
    wsPrepareSpy.mockClear();
    // Before shadow evidence exists, preparePolicyConfiguration loads Workspace evidence off Main and refuses with 409 (not 503).
    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'all', actor: localActor }, async () => {
      await expect(
        preparePolicyConfiguration({
          request: {
            targetFamily: 'policy',
            targetId: 'server',
            expectedRevision: 'rev-1',
            changes: { proposed: proposedActivePolicy, rationale: 'Activate shadow gate' },
          },
          actor: localActor,
          mode: 'local',
          coreDb: ownerOnly,
          files: fakeFiles as never,
          loadedPolicy: currentShadowPolicy,
        })
      ).rejects.toMatchObject({ code: 'policy_shadow_evidence_required', status: 409 });
    });
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(wsPrepareSpy).not.toHaveBeenCalled();

    // Record real shadow gate decision + linked completed audit off Main, then re-run: succeeds with 0 Main SQLite prepares!
    const shadowPolicyRevision = policyDigest(currentShadowPolicy);
    const shadowBindingDigest = policyDigest(shadowBinding);
    const shadowDecisionId = allocateEntityId('pd');
    const shadowSubject = {
      actor: { kind: 'user' as const, id: ownerUserId },
      principal: { kind: 'human' as const, id: ownerUserId },
      onBehalfOf: null,
      responsibleHumanId: ownerUserId,
      credentialKind: 'local' as const,
      process: null,
    };
    const shadowDigest = `sha256:${'b'.repeat(64)}`;
    await recordProductPermissionDecision({
      workspaceDb,
      workspaceId,
      decisionId: shadowDecisionId,
      ownerScope: 'workspace',
      policyEngineVersion: 'openkit-policy-kernel:v1',
      policySnapshotId: shadowPolicyRevision,
      subjectSummary: { kind: 'human', id: ownerUserId },
      action: 'tool.use',
      resourceSummary: mcpToolResource,
      contextSummary: { enforcementPoint: 'mcp.call-tool@decide' },
      result: 'allow',
      reasonCode: 'shadow_completed',
      enforcementPoint: 'mcp.call-tool@decide',
      mediation: {
        operation: 'mcp.call-tool',
        role: 'gate',
        stage: 'decide',
        proposalDigest: shadowDigest,
        authorizationRevision: shadowDigest,
        subject: shadowSubject,
        binding: { id: shadowBinding.id, digest: shadowBindingDigest },
        consumedStatements: [],
        invocations: [],
      },
      policyInvocation: {
        binding: { id: shadowBinding.id, digest: shadowBindingDigest },
        operation: 'mcp.call-tool',
        stage: 'decide',
        mode: 'gate',
        policyRevision: shadowPolicyRevision,
        authorizationRevision: shadowDigest,
        proposalDigest: shadowDigest,
        subject: shadowSubject,
        participant: { id: 'reviewer-agent', version: participantVersion },
        inputDigest: shadowDigest,
        outputDigest: shadowDigest,
        outcome: 'completed',
        startedAt: nowIso,
        completedAt: nowIso,
        capabilityCallId: null,
      },
    });

    coreDb.sqlite
      .prepare("UPDATE users SET kind = 'local', personal_workspace_id = ? WHERE id = ?")
      .run(workspaceId, ownerUserId);
    prepareSpy.mockClear();
    wsPrepareSpy.mockClear();
    await withWorkerWorkspaceMembership(ownerOnly, { mode: 'all', actor: localActor }, async () => {
      const prepared = await preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: 'rev-1',
          changes: { proposed: proposedActivePolicy, rationale: 'Activate shadow gate' },
        },
        actor: localActor,
        mode: 'local',
        coreDb: ownerOnly,
        files: fakeFiles as never,
        loadedPolicy: currentShadowPolicy,
      });
      expect(prepared.policyProposal.validation).toBe('valid');

      // Ineffective resource container on a Server Policy prohibition emits a plan warning.
      const ineffectiveProposal = await preparePolicyConfiguration({
        request: {
          targetFamily: 'policy',
          targetId: 'server',
          expectedRevision: 'rev-1',
          changes: {
            proposed: {
              schemaVersion: 1,
              statements: [
                ...currentShadowPolicy.statements,
                {
                  id: 'ineffective-launch-on-user',
                  kind: 'permission',
                  state: 'active',
                  effect: 'prohibit',
                  grant: { kind: 'ordinary' },
                  author: { kind: 'human', id: ownerUserId },
                  authority: { kind: 'human', userId: ownerUserId },
                  authoredAt: nowIso,
                  scope: {
                    subjects: [{ kind: 'human', id: ownerUserId }],
                    actions: ['runtime.launch'],
                    resources: [
                      {
                        kind: 'container',
                        container: {
                          owner: { kind: 'user', userId: ownerUserId },
                          kind: 'user',
                          id: ownerUserId,
                        },
                      },
                    ],
                  },
                  lifetime: {
                    anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
                  },
                },
              ],
            },
            rationale: 'Test ineffective scope warning',
          },
        },
        actor: localActor,
        mode: 'local',
        coreDb: ownerOnly,
        files: fakeFiles as never,
        loadedPolicy: currentShadowPolicy,
      });
      expect(ineffectiveProposal.plan.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'policy_restriction_ineffective_scope' }),
        ])
      );
    });
    expect(prepareSpy).not.toHaveBeenCalled();
    expect(wsPrepareSpy).not.toHaveBeenCalled();
  });

  it('keeps an exhausted personal permission statement used up after a storage worker restart (family 31)', async () => {
    const { dataRoot, coreDb, workspaceDb, userDb, ownerUserId } = setupCoreWithUserAndWorkspace(
      'openkit-pol-contract-user-restart-'
    );
    // Close test-only fixture SQLite handles so clean-at-rest restart closes WAL files cleanly.
    userDb.sqlite.close();
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();

    const statementRef = {
      id: 'stmt.personal.once',
      digest: policyDigest({ id: 'stmt.personal.once', limit: 1, scope: 'user' }),
    };

    const recordPersonalUse = () =>
      recordProductPermissionDecision({
        userDb,
        decisionId: allocateEntityId('pd'),
        ownerScope: 'user',
        policyEngineVersion: 'nanocore-policy:v1',
        policySnapshotId: policyDigest({ schemaVersion: 1, statements: [] }),
        subjectSummary: { principal: { kind: 'human', id: ownerUserId } },
        action: 'memory.write',
        resourceSummary: { kind: 'user', userId: ownerUserId },
        contextSummary: { operation: 'memory.write' },
        result: 'allow',
        reasonCode: 'granted',
        enforcementPoint: 'memory.write@decide',
        mediation: {
          operation: 'memory.write',
          stage: 'decide',
          proposalDigest: policyDigest({ op: 'memory.write', scope: 'user' }),
          authorizationRevision: policyDigest({ rev: 1 }),
          subject: {
            principal: { kind: 'human', id: ownerUserId },
            onBehalfOf: null,
            actor: { kind: 'user', id: ownerUserId },
            process: null,
            credentialKind: 'session',
            responsibleHumanId: ownerUserId,
          },
          role: 'final',
          kernel: { effect: 'allow', reason: 'granted' },
          invocations: [],
          consumedStatements: [statementRef],
        },
        uses: [{ statement: statementRef, limit: 1 }],
        auditActor: { kind: 'user', id: ownerUserId },
      });

    await recordPersonalUse();
    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'user', userId: ownerUserId },
        statementRef
      )
    ).toBe(1);

    // Simulate a Core restart by shutting down the storage worker completely.
    await shutdownCoreStorageClient(dataRoot);

    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'user', userId: ownerUserId },
        statementRef
      )
    ).toBe(1);

    await expect(recordPersonalUse()).rejects.toMatchObject({ code: 'conflict', status: 409 });
    expect(
      await readPolicyStatementUseCountOffMain(
        dataRoot,
        { kind: 'user', userId: ownerUserId },
        statementRef
      )
    ).toBe(1);
  });

  it('enforces evaluated_rules_json SQL CHECK in core, workspace, and user databases, keeps legacy NULL rows readable, and fails closed on damaged JSON in copy verification', () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId } = setupCoreWithUserAndWorkspace(
      'openkit-pol-eval-rules-check-'
    );
    const wsDb = openWorkspaceDb(dataRoot, workspaceId);
    const userDb = openUserDb(dataRoot, ownerUserId);
    applyScopedMigrations(wsDb);
    applyScopedMigrations(userDb);
    const insertSql = `INSERT INTO permission_decisions (
      decision_id, schema_version, owner_scope, workspace_id, policy_engine_version,
      policy_snapshot_id, subject_summary_json, action, resource_summary_json,
      context_summary_json, result, reason_code, enforcement_point, mediation_json,
      evaluated_rules_json, required_approval_kind, approval_id, audit_event_id, created_at
    ) VALUES (?, 1, ?, ?, 'fixture:v1', 'snap', '{}', 'tool.use', '{}', '{}', 'allow', 'granted', 'test', NULL, ?, NULL, NULL, NULL, '2026-12-26T00:00:00.000Z')`;
    try {
      for (const [db, scope, wsId] of [
        [coreDb.sqlite, 'server', null],
        [wsDb.sqlite, 'workspace', workspaceId],
        [userDb.sqlite, 'user', null],
      ] as const) {
        expect(() =>
          db
            .prepare(insertSql)
            .run('pd_00000000-0000-7000-8000-000000000101', scope, wsId, 'not-json')
        ).toThrow();
        expect(() =>
          db.prepare(insertSql).run('pd_00000000-0000-7000-8000-000000000102', scope, wsId, '[]')
        ).toThrow();
        const legacyId = 'pd_00000000-0000-7000-8000-000000000103';
        db.prepare(insertSql).run(legacyId, scope, wsId, null);
        const legacyRow = db
          .prepare('SELECT * FROM permission_decisions WHERE decision_id = ?')
          .get(legacyId);
        expect(readPermissionDecisionRowV1(legacyRow).evaluatedRules).toBeUndefined();
      }

      const damagedId = 'pd_00000000-0000-7000-8000-000000000199';
      wsDb.sqlite
        .prepare(insertSql)
        .run(
          damagedId,
          'workspace',
          workspaceId,
          JSON.stringify({ schemaVersion: 1, entries: [], truncated: true })
        );
      const damagedRows = wsDb.sqlite
        .prepare('SELECT * FROM permission_decisions WHERE decision_id = ?')
        .all(damagedId) as Record<string, unknown>[];
      expect(() => readPermissionDecisionRowV1(damagedRows[0])).toThrow();
      expect(() =>
        policyCopy[0]!.verify({
          rows: (table: string) => (table === 'permission_decisions' ? damagedRows : []),
        } as unknown as Parameters<NonNullable<(typeof policyCopy)[0]['verify']>>[0])
      ).toThrow();
    } finally {
      wsDb.sqlite.close();
      userDb.sqlite.close();
    }
  });

  it('reuses only the deep-frozen compiled document in readAdmittedPolicyDocumentOffMain and refuses in-place mutations on rawInput identically to fresh copies', async () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId, memberUserId } =
      setupCoreWithUserAndWorkspace('openkit-pol-offmain-mutable-');
    const rawPolicy = {
      schemaVersion: 1 as const,
      groups: [{ id: 'contractors', members: [] as string[] }],
      statements: [
        {
          id: 'prohibit-tool-contractors',
          kind: 'permission' as const,
          state: 'active' as const,
          author: { kind: 'human' as const, id: ownerUserId },
          authority: { kind: 'human' as const, userId: ownerUserId },
          authoredAt: '2026-12-26T00:00:00.000Z',
          lifetime: {
            anchor: {
              kind: 'workspace' as const,
              id: workspaceId,
              owner: { kind: 'workspace' as const, workspaceId },
            },
          },
          scope: {
            subjects: [{ kind: 'group' as const, id: 'contractors' }],
            resources: [
              {
                kind: 'mcp-tool' as const,
                workspaceId,
                serverId: 'openkit-work',
                toolName: 'work.artifact.submit',
              },
            ],
            actions: ['tool.use'],
          },
          effect: 'prohibit' as const,
          grant: { kind: 'ordinary' as const },
        },
      ],
    };
    const compiled = compileServerPolicy(rawPolicy);
    expect(compiled.invalidError).toBeUndefined();
    expect(compiled.hasActiveStatements).toBe(true);
    await recordProductPermissionDecision({
      coreDb,
      decisionId: allocateEntityId('pd'),
      ownerScope: 'server',
      policyEngineVersion: 'nanocore-policy:v1',
      policySnapshotId: compiled.revision,
      subjectSummary: { kind: 'user', id: ownerUserId },
      action: 'workspace.configure',
      resourceSummary: { kind: 'policy', policyRevision: compiled.revision },
      contextSummary: { operation: 'policy.write' },
      result: 'allow',
      reasonCode: 'granted',
      enforcementPoint: 'policy.write@decide',
      auditActor: { kind: 'user', id: ownerUserId },
    });

    // Mutate the original raw input in place after compiling and admitting the empty-group revision.
    rawPolicy.groups[0]!.members.push(memberUserId);
    const freshCopy: PolicyDocumentV1 = structuredClone(rawPolicy);

    // Both the mutated original raw object and a fresh copy of those bytes fail closed as unadmitted.
    for (const candidate of [rawPolicy, freshCopy]) {
      await expect(
        readAdmittedPolicyDocumentOffMain(dataRoot, candidate, compiled)
      ).rejects.toMatchObject({
        code: 'policy_admission_unavailable',
        status: 503,
      });
    }

    // Passing the deep-frozen compiled document hits the O(1) fast path without re-parsing.
    const parseSpy = vi.spyOn(PolicyDocumentV1Schema, 'parse');
    try {
      const admitted = await readAdmittedPolicyDocumentOffMain(
        dataRoot,
        compiled.document,
        compiled
      );
      expect(admitted).toBe(compiled.document);
      expect(parseSpy).not.toHaveBeenCalled();
    } finally {
      parseSpy.mockRestore();
    }

    // An invalid compiled Policy still fails closed with 503 on its rawInput.
    const brokenRaw = { schemaVersion: 1, statements: 'not-an-array' };
    const brokenCompiled = compileServerPolicy(brokenRaw);
    expect(brokenCompiled.invalidError).toBeDefined();
    await expect(
      readAdmittedPolicyDocumentOffMain(dataRoot, brokenRaw, brokenCompiled)
    ).rejects.toMatchObject({
      code: 'policy_admission_unavailable',
      status: 503,
    });
  });
});
