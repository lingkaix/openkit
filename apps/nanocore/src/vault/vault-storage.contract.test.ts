import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listServerAuditEvents,
  listWorkspaceAuditEvents,
  prepareAuditEvent,
} from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { createGate } from '../runtime/gate.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn } from '../runtime/work-history-writes.js';
import { configureOwnedSqlite } from '../storage/control-store-config.js';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { bindWorkspaceSqlite, type CoreDb, openCoreDb, type WorkspaceDb } from '../storage/db.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import { checkVaultGrantCommandIntentAsync } from './vault-grant-requests.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import {
  createVaultGrantOffMain,
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  createVaultReferenceOffMain,
  createVaultUseRecordOffMain,
  getVaultGrantOffMain,
  getVaultInjectionPlanOffMain,
  getVaultInjectionReceiptOffMain,
  getVaultReferenceOffMain,
  narrowVaultGrantOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
  sealWorkspaceVaultOffMain,
} from './vault-storage.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

const openDbs: Array<{ close(): void }> = [];
const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  await shutdownAllCoreStorageClients();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function setupVaultFixture(): {
  dataRoot: string;
  coreDb: CoreDb;
  workspaceDb: WorkspaceDb;
  workspaceId: string;
  ownerUserId: string;
  localActor: Actor;
  context: AdmittedOperationContext;
  unlockState: ReturnType<typeof createVaultUnlockState>;
} {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-contract-'));
  tempRoots.push(dataRoot);

  const coreDb = openCoreDb(dataRoot);
  openDbs.push(coreDb.sqlite);
  applyMigrations(coreDb);

  const ownerUserId = allocateEntityId('usr');
  const workspaceId = allocateEntityId('ws');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  coreDb.sqlite
    .prepare(
      `INSERT INTO users (
         id, display_name, email, email_verified, image, created_at, updated_at, kind, status
       ) VALUES (?, 'Vault Owner', ?, 1, NULL, ?, ?, 'local', 'active')`
    )
    .run(ownerUserId, `${ownerUserId}@local.openkit.invalid`, nowMs, nowMs);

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
  openDbs.push(wsSqlite);
  configureOwnedSqlite(wsSqlite);
  applyNativeScopeMigrations(wsSqlite, 'workspace');
  wsSqlite
    .prepare(
      `INSERT INTO control_workspaces (id, schema_version, revision, record_json)
       VALUES (?, 1, 1, ?)`
    )
    .run(
      workspaceId,
      JSON.stringify({
        id: workspaceId,
        kind: 'workspace',
        name: 'Vault Test Workspace',
        ownerUserId,
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    );
  wsSqlite
    .prepare(
      `INSERT INTO workspace_members (
         workspace_id, user_id, status, invitation_id, joined_at, removed_at, revision, created_at, updated_at
       ) VALUES (?, ?, 'active', NULL, ?, NULL, 1, ?, ?)`
    )
    .run(workspaceId, ownerUserId, nowIso, nowIso, nowIso);
  const workspaceDb = bindWorkspaceSqlite(wsSqlite, dataRoot, workspaceId);

  const localActor: Actor = { kind: 'local', userId: ownerUserId };
  const context: AdmittedOperationContext = {
    kind: 'public',
    actor: localActor,
    actorRef: { kind: 'user', id: ownerUserId },
    caller: { kind: 'user', userId: ownerUserId, isDeploymentAdministrator: true },
    scope: { kind: 'workspace', workspaceId },
  };
  const unlockState = createVaultUnlockState({
    backendKind: 'encrypted-file',
    storeDir: join(dataRoot, 'vault-store'),
  });
  unlockState.unlock({ masterKey: randomBytes(32) });

  return {
    dataRoot,
    coreDb,
    workspaceDb,
    workspaceId,
    ownerUserId,
    localActor,
    context,
    unlockState,
  };
}

describe('Vault Tier 1 storage contracts', () => {
  it('refuses plans and receipts on revoked or expired grants immediately and cascades revocation', async () => {
    const { dataRoot, workspaceId, ownerUserId } = setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const planId = `plan_${randomUUID()}`;
    const receiptId = `receipt_${randomUUID()}`;
    const useId = allocateEntityId('vu');
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'API key',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
    });

    await createVaultGrantOffMain(dataRoot, {
      grantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      subjectSummary: 'Gateway use',
    });

    await createVaultInjectionPlanOffMain(dataRoot, {
      planId,
      grantId,
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now,
    });

    await createVaultInjectionReceiptOffMain(dataRoot, {
      receiptId,
      planId,
      grantId,
      capabilityCallId: allocateEntityId('cap'),
      backendSummary: 'encrypted-file',
      injectedAt: now,
      revocationStatus: 'active',
    });

    const useAudit = prepareAuditEvent({
      workspaceId,
      actor: { kind: 'user', id: ownerUserId },
      action: 'vault.resolve',
      outcome: 'succeeded',
      resource: `vault-reference:${referenceId}`,
      vaultGrantId: grantId,
      summary: 'Vault credential resolved.',
    });
    const useRecord = await createVaultUseRecordOffMain(dataRoot, {
      useId,
      ownerScope: 'workspace',
      workspaceId,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      backendKind: 'encrypted-file',
      resolvingPath: 'plan',
      grantId,
      planId,
      receiptId,
      outcome: 'succeeded',
      auditEventId: useAudit.id,
      usedAt: now,
      audit: useAudit,
    });
    expect(useRecord.useId).toBe(useId);
    expect(useRecord.auditEventId).toBe(useAudit.id);

    const wsAudits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(
      wsAudits.some((event) => event.id === useAudit.id && event.vaultGrantId === grantId)
    ).toBe(true);

    // Revoke grant: cascades plan and receipt immediately; next plan/receipt refuses with zero grace.
    await revokeVaultGrantOffMain(dataRoot, {
      grantId,
      owner: { ownerScope: 'workspace', workspaceId },
    });
    expect((await getVaultInjectionPlanOffMain(dataRoot, planId))?.status).toBe('revoked');
    expect((await getVaultInjectionReceiptOffMain(dataRoot, receiptId))?.revocationStatus).toBe(
      'revoked'
    );

    await expect(
      createVaultInjectionPlanOffMain(dataRoot, {
        planId: `plan_${randomUUID()}`,
        grantId,
        injectionVisibility: 'gateway-only',
        expirationBehavior: 'fail-closed',
        revocationBehavior: 'immediate-revoke',
        redactionRule: 'no-secret-material',
        backendCapabilityRequirement: 'gateway',
      })
    ).rejects.toMatchObject({ code: 'vault_grant_not_active' });

    // Expired grant is immediately refused for new plans too.
    const expiredGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(dataRoot, {
      grantId: expiredGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await expect(
      createVaultInjectionPlanOffMain(dataRoot, {
        planId: `plan_${randomUUID()}`,
        grantId: expiredGrantId,
        injectionVisibility: 'gateway-only',
        expirationBehavior: 'fail-closed',
        revocationBehavior: 'immediate-revoke',
        redactionRule: 'no-secret-material',
        backendCapabilityRequirement: 'gateway',
      })
    ).rejects.toMatchObject({ code: 'vault_grant_not_active' });

    // Revoking reference revokes active grants and refuses future grant creation.
    const thirdGrantId = allocateEntityId('grant');
    await createVaultGrantOffMain(dataRoot, {
      grantId: thirdGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    await revokeVaultReferenceOffMain(dataRoot, {
      referenceId,
      owner: { ownerScope: 'workspace', workspaceId },
    });
    expect(
      (await getVaultGrantOffMain(dataRoot, { ownerScope: 'workspace', workspaceId }, thirdGrantId))
        ?.status
    ).toBe('revoked');
    expect(
      (
        await getVaultReferenceOffMain(
          dataRoot,
          { ownerScope: 'workspace', workspaceId },
          referenceId
        )
      )?.status
    ).toBe('revoked');
    await expect(
      createVaultGrantOffMain(dataRoot, {
        grantId: allocateEntityId('grant'),
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId,
        allowedInjectionPaths: ['gateway-only'],
        lifetime: 'workspace',
      })
    ).rejects.toMatchObject({ code: 'vault_reference_inactive' });
  });

  it('enforces strictly monotonic grant narrowing with atomic audit and cascades prior plans', async () => {
    const { dataRoot, workspaceId, ownerUserId } = setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const wideGrantId = allocateEntityId('grant');
    const narrowGrantId = allocateEntityId('grant');
    const planId = `plan_${randomUUID()}`;

    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'MCP key',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
    });
    await createVaultGrantOffMain(dataRoot, {
      grantId: wideGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId,
      grantId: wideGrantId,
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
    });

    // No-op narrowing refuses with 400 and leaves original grant active.
    await expect(
      narrowVaultGrantOffMain(dataRoot, {
        grantId: wideGrantId,
        replacementGrantId: allocateEntityId('grant'),
        constraints: {},
        owner: { ownerScope: 'workspace', workspaceId },
      })
    ).rejects.toBeInstanceOf(VaultGrantNarrowingError);
    expect(
      (await getVaultGrantOffMain(dataRoot, { ownerScope: 'workspace', workspaceId }, wideGrantId))
        ?.status
    ).toBe('active');

    // Strictly narrower replacement revokes predecessor, writes linked audit, and cascades prior plan.
    const narrowAudit = prepareAuditEvent({
      workspaceId,
      actor: { kind: 'user', id: ownerUserId },
      action: 'vault.workspace_narrow-grant',
      outcome: 'succeeded',
      resource: `vault-grant:${wideGrantId}`,
      vaultGrantId: narrowGrantId,
      summary: 'Grant narrowed.',
    });
    const narrowed = await narrowVaultGrantOffMain(dataRoot, {
      grantId: wideGrantId,
      replacementGrantId: narrowGrantId,
      constraints: { targetCapabilityId: 'mcp.list-tools' },
      owner: { ownerScope: 'workspace', workspaceId },
      audit: narrowAudit,
    });
    expect(narrowed.revokedGrant.status).toBe('revoked');
    expect(narrowed.grant.grantId).toBe(narrowGrantId);
    expect(narrowed.grant.targetCapabilityId).toBe('mcp.list-tools');
    expect((await getVaultInjectionPlanOffMain(dataRoot, planId))?.status).toBe('revoked');

    const wsAudits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(
      wsAudits.some((event) => event.id === narrowAudit.id && event.vaultGrantId === narrowGrantId)
    ).toBe(true);

    // Changing capability to a sibling (non-narrowing) refuses with 400.
    await expect(
      narrowVaultGrantOffMain(dataRoot, {
        grantId: narrowGrantId,
        replacementGrantId: allocateEntityId('grant'),
        constraints: { targetCapabilityId: 'mcp.call-tool' },
        owner: { ownerScope: 'workspace', workspaceId },
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('seals active Workspace Vault plans, receipts, and run-bound tokens atomically (RG-B5)', async () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId } = setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const planId = `plan_${randomUUID()}`;
    const receiptId = `receipt_${randomUUID()}`;
    const tokenId = allocateEntityId('tok');
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Sealed key',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
    });
    await createVaultGrantOffMain(dataRoot, {
      grantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId,
      grantId,
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now,
    });
    await createVaultInjectionReceiptOffMain(dataRoot, {
      receiptId,
      planId,
      grantId,
      capabilityCallId: allocateEntityId('cap'),
      backendSummary: 'encrypted-file',
      injectedAt: now,
      revocationStatus: 'active',
    });
    const runSubject = {
      kind: 'automation',
      id: `auto_${randomUUID()}`,
      responsibleUserId: ownerUserId,
      grants: [],
      lineage: {
        workspaceId,
        threadId: allocateEntityId('th'),
        turnId: allocateEntityId('tu'),
        launchId: allocateEntityId('launch'),
        packageSnapshotId: `pkg_${randomUUID()}`,
      },
      attemptId: `att_${randomUUID()}`,
      planId,
      grantId,
      referenceId,
      materialVersion: 1,
      receiptId,
    };
    coreDb.sqlite
      .prepare(
        `INSERT INTO openkit_access_tokens (
           token_id, token_hash, owner_user_id, scope, workspace_ids_json, status,
           issued_at, expires_at, run_subject_json
         ) VALUES (?, ?, ?, 'workspace', ?, 'active', ?, ?, ?)`
      )
      .run(
        tokenId,
        `sha256:${'0'.repeat(64)}`,
        ownerUserId,
        JSON.stringify([workspaceId]),
        now,
        new Date(Date.now() + 3600_000).toISOString(),
        JSON.stringify(runSubject)
      );

    await sealWorkspaceVaultOffMain(dataRoot, workspaceId);

    expect((await getVaultInjectionPlanOffMain(dataRoot, planId))?.status).toBe('revoked');
    expect((await getVaultInjectionReceiptOffMain(dataRoot, receiptId))?.revocationStatus).toBe(
      'stale-session'
    );
    const tokenRow = coreDb.sqlite
      .prepare('SELECT revoked_at FROM openkit_access_tokens WHERE token_id = ?')
      .get(tokenId) as { revoked_at: string | null };
    expect(tokenRow.revoked_at).not.toBeNull();
  });

  it('serves Vault and Server MCP operations with zero Main SQLite prepares and zero secret leakage', async () => {
    const { dataRoot, coreDb, workspaceDb, workspaceId, localActor, context, unlockState } =
      setupVaultFixture();
    const secretValue = `vault-tier1-secret-${randomBytes(12).toString('hex')}`;
    const rotatedValue = `vault-tier1-rotated-${randomBytes(12).toString('hex')}`;

    const vaultOps = createVaultOperationImplementations({
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
    });
    const serverMcpOps = createServerMcpVaultOperationImplementations({
      dataRoot,
      vaultUnlockState: unlockState,
    });

    const coreSpy = vi.spyOn(coreDb.sqlite, 'prepare');
    const wsSpy = vi.spyOn(workspaceDb.sqlite, 'prepare');
    const replies: unknown[] = [];

    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const wsRef = await vaultOps['vault.secret-create'](
          { workspaceId, secretKind: 'api-key', material: secretValue },
          context
        );
        replies.push(wsRef);
        const wsList = await vaultOps['vault.reference-list']({ workspaceId }, context);
        replies.push(wsList);
        expect(wsList.items.some((item) => item.referenceId === wsRef.referenceId)).toBe(true);

        const wsGrant = await vaultOps['vault.grant-create'](
          { workspaceId, referenceId: wsRef.referenceId },
          context
        );
        replies.push(wsGrant);
        const wsGrants = await vaultOps['vault.grant-list']({ workspaceId }, context);
        replies.push(wsGrants);
        expect(wsGrants.items.some((item) => item.grantId === wsGrant.grantId)).toBe(true);

        const serverRef = await serverMcpOps['vault.server-mcp-secret-create'](
          { requestId: randomUUID(), material: secretValue },
          context
        );
        replies.push(serverRef);
        const serverRotated = await serverMcpOps['vault.server-mcp-secret-rotate'](
          { requestId: randomUUID(), referenceId: serverRef.referenceId, material: rotatedValue },
          context
        );
        replies.push(serverRotated);
        expect(serverRotated.currentVersion).toBe(2);

        const serverGrant = await serverMcpOps['vault.server-mcp-grant-create'](
          { requestId: randomUUID(), referenceId: serverRef.referenceId },
          context
        );
        replies.push(serverGrant);

        const narrowed = await serverMcpOps['vault.server-mcp-grant-narrow'](
          {
            requestId: randomUUID(),
            grantId: serverGrant.grantId,
            constraints: { targetCapabilityId: 'mcp.list-tools' },
          },
          context
        );
        replies.push(narrowed);
        expect(narrowed.revokedGrant.status).toBe('revoked');
        expect(narrowed.grant.targetCapabilityId).toBe('mcp.list-tools');

        const revokedRef = await serverMcpOps['vault.server-mcp-secret-revoke'](
          { requestId: randomUUID(), referenceId: serverRef.referenceId },
          context
        );
        replies.push(revokedRef);
        expect(revokedRef.status).toBe('revoked');
      }
    );

    expect(coreSpy).not.toHaveBeenCalled();
    expect(wsSpy).not.toHaveBeenCalled();

    const serverAudits = await listServerAuditEvents(dataRoot, CORE_CALLER);
    expect(serverAudits.some((event) => event.action === 'vault.server-mcp-grant-narrow')).toBe(
      true
    );

    const serialized = JSON.stringify({ replies, serverAudits });
    expect(serialized).not.toContain(secretValue);
    expect(serialized).not.toContain(rotatedValue);
  });

  it('verifies checkVaultGrantCommandIntentAsync off Main with zero Main SQLite prepares', async () => {
    const { dataRoot, coreDb, workspaceDb, workspaceId, ownerUserId, localActor, unlockState } =
      setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const requestId = allocateEntityId('ar');
    const now = new Date().toISOString();

    unlockState.backend().store({
      referenceId,
      material: `intent-secret-${randomBytes(8).toString('hex')}`,
      metadata: { ownerScope: 'workspace', workspaceId },
    });
    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Intent key',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
    });

    const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
    await createThread(history, {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Vault Request Thread',
      preview: 'Request vault grant',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });
    await createTurn(history, {
      turn: {
        id: turnId,
        owner: { kind: 'workspace', workspaceId },
        threadId,
        triggerActor: { kind: 'user', id: ownerUserId },
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Request vault grant',
      start: true,
    });
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const record = await createGate(dataRoot, target, {
      requestId,
      workspaceId,
      threadId,
      raisingTurnId: turnId,
      requestItemId: allocateEntityId('it'),
      kind: 'approval',
      requesterKind: 'person',
      responsibleUserId: ownerUserId,
      expectedGeneration: target.generation,
      expectedTurnRevision: 1,
      blocking: false,
      agentId: null,
      launchId: null,
      approval: {
        kind: 'permission',
        title: 'Credential grant request',
        description: 'Review terms.',
      },
      governedIntent: {
        operation: 'vault.grant-issue',
        terms: {
          ownerScope: 'workspace',
          referenceId,
          lifetime: 'workspace',
          injectionPath: 'gateway-only',
        },
        origin: { kind: 'public', actor: { kind: 'local', userId: ownerUserId } },
      },
      now,
    });

    const coreSpy = vi.spyOn(coreDb.sqlite, 'prepare');
    const wsSpy = vi.spyOn(workspaceDb.sqlite, 'prepare');

    await checkVaultGrantCommandIntentAsync(
      { coreDb: { dataRoot }, dataRoot, vaultUnlockState: unlockState },
      record,
      localActor
    );
    expect(coreSpy).not.toHaveBeenCalled();
    expect(wsSpy).not.toHaveBeenCalled();

    // A record of another command is refused, never passed.
    await expect(
      checkVaultGrantCommandIntentAsync(
        { coreDb: { dataRoot }, dataRoot, vaultUnlockState: unlockState },
        { ...record, governedIntent: { ...record.governedIntent, operation: 'memory.forget' } },
        localActor
      )
    ).rejects.toMatchObject({ code: 'recovery_required' });

    // Once the reference is revoked, the approval intent check immediately refuses.
    await revokeVaultReferenceOffMain(dataRoot, {
      referenceId,
      owner: { ownerScope: 'workspace', workspaceId },
    });
    await expect(
      checkVaultGrantCommandIntentAsync(
        { coreDb: { dataRoot }, dataRoot, vaultUnlockState: unlockState },
        record,
        localActor
      )
    ).rejects.toMatchObject({ status: 409 });
    expect(coreSpy).not.toHaveBeenCalled();
    expect(wsSpy).not.toHaveBeenCalled();
  });
});
