import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents, prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import { getGate, respondGate } from '../runtime/gate.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread } from '../runtime/work-history-writes.js';
import { configureOwnedSqlite } from '../storage/control-store-config.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { bindWorkspaceSqlite, type CoreDb, openCoreDb, type WorkspaceDb } from '../storage/db.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantOffMain,
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  createVaultReferenceOffMain,
  createVaultUseRecordOffMain,
  getVaultGrantOffMain,
  getVaultInjectionPlanOffMain,
  getVaultInjectionReceiptOffMain,
  getVaultReferenceOffMain,
  getVaultUseRecordOffMain,
  listVaultGrantsOffMain,
  narrowVaultGrantOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
  vaultStorageOperations,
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

async function setupVaultFixture(): Promise<{
  dataRoot: string;
  coreDb: CoreDb;
  workspaceDb: WorkspaceDb;
  workspaceId: string;
  ownerUserId: string;
  localActor: Actor;
  context: AdmittedOperationContext;
  unlockState: ReturnType<typeof createVaultUnlockState>;
  masterKey: Uint8Array;
}> {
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
    dataRoot,
  });
  const masterKey = randomBytes(32);
  await unlockState.unlock({ masterKey });

  return {
    dataRoot,
    coreDb,
    workspaceDb,
    workspaceId,
    ownerUserId,
    localActor,
    context,
    unlockState,
    masterKey,
  };
}

describe('Vault Tier 1 storage contracts', () => {
  it('refuses plans and receipts on revoked or expired grants immediately and cascades revocation', async () => {
    const { dataRoot, workspaceId, ownerUserId } = await setupVaultFixture();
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
    const { dataRoot, workspaceId, ownerUserId } = await setupVaultFixture();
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

  it('binds Server MCP grant creation to one receipted grant and rejects grant-ID conflicts (A1)', async () => {
    const { dataRoot, localActor, context, unlockState } = await setupVaultFixture();
    const serverMcpOps = createServerMcpVaultOperationImplementations({
      dataRoot,
      vaultUnlockState: unlockState,
    });
    const secret = `mcp-a1-secret-${randomBytes(8).toString('hex')}`;

    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const refA = await serverMcpOps['vault.server-mcp-secret-create'](
          { requestId: randomUUID(), material: secret },
          context
        );
        const refB = await serverMcpOps['vault.server-mcp-secret-create'](
          { requestId: randomUUID(), material: secret },
          context
        );

        const createRequestId = randomUUID();
        const expiryA = new Date(Date.now() + 600_000).toISOString();
        const expiryB = new Date(Date.now() + 900_000).toISOString();

        const first = await serverMcpOps['vault.server-mcp-grant-create'](
          { requestId: createRequestId, referenceId: refA.referenceId, expiresAt: expiryA },
          context
        );
        const replay = await serverMcpOps['vault.server-mcp-grant-create'](
          { requestId: createRequestId, referenceId: refA.referenceId, expiresAt: expiryA },
          context
        );
        expect(replay.grantId).toBe(first.grantId);
        expect((await serverMcpOps['vault.server-mcp-grant-list']({}, context)).items).toHaveLength(
          1
        );

        // Changing expiry under the same requestId refuses 409 idempotency_key_conflict.
        await expect(
          serverMcpOps['vault.server-mcp-grant-create'](
            { requestId: createRequestId, referenceId: refA.referenceId, expiresAt: expiryB },
            context
          )
        ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

        // After revoking the original grant, repeating the original create returns the revoked
        // grant and never creates a second active grant.
        await serverMcpOps['vault.server-mcp-grant-revoke'](
          { requestId: randomUUID(), grantId: first.grantId },
          context
        );
        const afterRevoke = await serverMcpOps['vault.server-mcp-grant-create'](
          { requestId: createRequestId, referenceId: refA.referenceId, expiresAt: expiryA },
          context
        );
        expect(afterRevoke.grantId).toBe(first.grantId);
        expect(afterRevoke.status).toBe('revoked');
        const listed = (await serverMcpOps['vault.server-mcp-grant-list']({}, context)).items;
        expect(listed).toHaveLength(1);
        expect(listed[0]?.status).toBe('revoked');

        // Reusing a grantId directly at storage with a different reference refuses 409 conflict.
        const directGrantId = allocateEntityId('grant');
        await createVaultGrantOffMain(dataRoot, {
          grantId: directGrantId,
          vaultReferenceId: refA.referenceId,
          ownerScope: 'server',
          allowedInjectionPaths: ['gateway-only'],
          lifetime: 'server',
        });
        await expect(
          createVaultGrantOffMain(dataRoot, {
            grantId: directGrantId,
            vaultReferenceId: refB.referenceId,
            ownerScope: 'server',
            allowedInjectionPaths: ['gateway-only'],
            lifetime: 'server',
          })
        ).rejects.toMatchObject({ code: 'vault_grant_conflict', status: 409 });
      }
    );
  });

  it('refuses Workspace receipts after grant expiry, delayed revocation races, or version advance (A2)', async () => {
    const { dataRoot, workspaceId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Workspace supply key',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
    });

    // 1. Short-lived grant: plan created before expiry, then deadline passes -> receipt refuses.
    const expiringGrantId = allocateEntityId('grant');
    const expiringPlanId = `plan_${randomUUID()}`;
    await createVaultGrantOffMain(dataRoot, {
      grantId: expiringGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
      expiresAt: new Date(Date.now() + 80).toISOString(),
    });
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId: expiringPlanId,
      grantId: expiringGrantId,
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now,
    });
    await new Promise((resolve) => setTimeout(resolve, 120));

    const lateReceiptId = `receipt_${randomUUID()}`;
    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId: lateReceiptId,
        planId: expiringPlanId,
        grantId: expiringGrantId,
        capabilityCallId: allocateEntityId('cap'),
        backendSummary: 'encrypted-file',
        injectedAt: new Date().toISOString(),
        revocationStatus: 'active',
      })
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });
    expect(await getVaultInjectionReceiptOffMain(dataRoot, lateReceiptId)).toBeNull();

    // 2. Revocation race: grant revoked and cascaded before a delayed Core plan write lands.
    const racedGrantId = allocateEntityId('grant');
    const racedPlanId = `plan_${randomUUID()}`;
    await createVaultGrantOffMain(dataRoot, {
      grantId: racedGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    await revokeVaultGrantOffMain(dataRoot, {
      grantId: racedGrantId,
      owner: { ownerScope: 'workspace', workspaceId },
    });
    await expect(
      getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        vaultStorageOperations.ops.planCreate,
        {
          planId: racedPlanId,
          grantId: racedGrantId,
          grantOrigin: { scope: 'workspace', id: workspaceId, generation: 1 },
          materialVersion: 1,
          injectionVisibility: 'gateway-only',
          expirationBehavior: 'fail-closed',
          revocationBehavior: 'immediate-revoke',
          redactionRule: 'no-secret-material',
          backendCapabilityRequirement: 'gateway',
          now,
        }
      )
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });
    expect(await getVaultInjectionPlanOffMain(dataRoot, racedPlanId)).toBeNull();

    // 3. Version advance: Workspace plan created at v1, reference rotates to v2 -> receipt refuses.
    const versionGrantId = allocateEntityId('grant');
    const versionPlanId = `plan_${randomUUID()}`;
    await createVaultGrantOffMain(dataRoot, {
      grantId: versionGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId: versionPlanId,
      grantId: versionGrantId,
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now,
    });
    await advanceVaultReferenceOffMain(dataRoot, {
      owner: { ownerScope: 'workspace', workspaceId },
      referenceId,
      currentVersion: 2,
      expectedWriterGeneration: 0,
    });
    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId: `receipt_${randomUUID()}`,
        planId: versionPlanId,
        grantId: versionGrantId,
        capabilityCallId: allocateEntityId('cap'),
        backendSummary: 'encrypted-file',
        injectedAt: new Date().toISOString(),
        revocationStatus: 'active',
        expectedVersion: 1,
      })
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });
    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId: `receipt_${randomUUID()}`,
        planId: versionPlanId,
        grantId: versionGrantId,
        capabilityCallId: allocateEntityId('cap'),
        backendSummary: 'encrypted-file',
        injectedAt: new Date().toISOString(),
        revocationStatus: 'active',
        expectedVersion: 2,
      })
    ).rejects.toMatchObject({ code: 'vault_receipt_conflict', status: 409 });
  });

  it('refuses a conflicting Vault use under an existing useId without appending its audit (A3)', async () => {
    const { dataRoot, workspaceId, ownerUserId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const useId = allocateEntityId('vu');
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Use conflict key',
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

    const okAudit = prepareAuditEvent({
      workspaceId,
      actor: { kind: 'user', id: ownerUserId },
      action: 'vault.resolve',
      outcome: 'succeeded',
      resource: `vault-reference:${referenceId}`,
      vaultGrantId: grantId,
      summary: 'Vault credential resolved.',
    });
    const first = await createVaultUseRecordOffMain(dataRoot, {
      useId,
      ownerScope: 'workspace',
      workspaceId,
      vaultReferenceId: referenceId,
      materialVersion: 1,
      backendKind: 'encrypted-file',
      resolvingPath: 'grant',
      grantId,
      outcome: 'succeeded',
      auditEventId: okAudit.id,
      usedAt: now,
      audit: okAudit,
    });
    expect(first.outcome).toBe('succeeded');

    const failedAudit = prepareAuditEvent({
      workspaceId,
      actor: { kind: 'user', id: ownerUserId },
      action: 'vault.resolve',
      outcome: 'failed',
      resource: `vault-reference:${referenceId}`,
      vaultGrantId: grantId,
      summary: 'Vault credential resolution failed.',
    });
    await expect(
      createVaultUseRecordOffMain(dataRoot, {
        useId,
        ownerScope: 'workspace',
        workspaceId,
        vaultReferenceId: referenceId,
        materialVersion: 1,
        backendKind: 'encrypted-file',
        resolvingPath: 'grant',
        grantId,
        outcome: 'failed',
        failureCode: 'backend_unavailable',
        auditEventId: failedAudit.id,
        usedAt: now,
        audit: failedAudit,
      })
    ).rejects.toMatchObject({ code: 'vault_use_conflict', status: 409 });

    const stored = await getVaultUseRecordOffMain(
      dataRoot,
      { ownerScope: 'workspace', workspaceId },
      useId
    );
    expect(stored?.outcome).toBe('succeeded');
    expect(stored?.auditEventId).toBe(okAudit.id);

    const audits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(audits.filter((event) => event.action === 'vault.resolve')).toHaveLength(1);
    expect(audits.some((event) => event.id === failedAudit.id)).toBe(false);
  });

  it('refuses receipt and plan replays when material version differs while preserving exact-retry status (round 2 A1)', async () => {
    const { dataRoot, workspaceId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const planId = `plan_${randomUUID()}`;
    const receiptId = `receipt_${randomUUID()}`;
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Version-checked Workspace secret',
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
    const plan = await createVaultInjectionPlanOffMain(dataRoot, {
      planId,
      grantId,
      grantOwner: { ownerScope: 'workspace', workspaceId },
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now,
    });
    expect(plan.status).toBe('active');

    // Repeating the same planId with a different supplied materialVersion refuses 409 vault_plan_conflict.
    const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    await expect(
      getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        vaultStorageOperations.ops.planCreate,
        {
          planId,
          grantId,
          grantOrigin: {
            scope: 'workspace',
            id: workspaceId,
            generation: wsTarget.generation ?? 1,
          },
          materialVersion: 2,
          injectionVisibility: 'gateway-only',
          expirationBehavior: 'fail-closed',
          revocationBehavior: 'immediate-revoke',
          redactionRule: 'no-secret-material',
          backendCapabilityRequirement: 'gateway',
          now,
        }
      )
    ).rejects.toMatchObject({ code: 'vault_plan_conflict', status: 409 });

    const firstReceipt = await createVaultInjectionReceiptOffMain(dataRoot, {
      receiptId,
      planId,
      grantId,
      capabilityCallId: allocateEntityId('cap'),
      backendSummary: 'encrypted-file',
      injectedAt: now,
      revocationStatus: 'active',
      expectedVersion: 1,
    });
    expect(firstReceipt.revocationStatus).toBe('active');

    // Repeating the same receiptId with a different expectedVersion refuses 409 vault_receipt_conflict.
    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId,
        planId,
        grantId,
        capabilityCallId: firstReceipt.capabilityCallId!,
        backendSummary: 'encrypted-file',
        injectedAt: now,
        revocationStatus: 'active',
        expectedVersion: 2,
      })
    ).rejects.toMatchObject({ code: 'vault_receipt_conflict', status: 409 });

    // Revoking the grant marks the existing receipt revoked; an exact retry with version 1 returns revoked.
    await revokeVaultGrantOffMain(dataRoot, {
      grantId,
      owner: { ownerScope: 'workspace', workspaceId },
      now,
    });
    const exactRetry = await createVaultInjectionReceiptOffMain(dataRoot, {
      receiptId,
      planId,
      grantId,
      capabilityCallId: firstReceipt.capabilityCallId!,
      backendSummary: 'encrypted-file',
      injectedAt: now,
      revocationStatus: 'active',
      expectedVersion: 1,
    });
    expect(exactRetry.receiptId).toBe(receiptId);
    expect(exactRetry.revocationStatus).toBe('revoked');

    // Even after revocation, repeating with expectedVersion 2 still refuses 409 vault_receipt_conflict.
    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId,
        planId,
        grantId,
        capabilityCallId: firstReceipt.capabilityCallId!,
        backendSummary: 'encrypted-file',
        injectedAt: now,
        revocationStatus: 'active',
        expectedVersion: 2,
      })
    ).rejects.toMatchObject({ code: 'vault_receipt_conflict', status: 409 });
  });

  it('refuses an expired approved grant request before consuming its Gate claim (round 2 A2)', async () => {
    const { dataRoot, workspaceId, ownerUserId, localActor, context, unlockState } =
      await setupVaultFixture();

    const threadId = allocateEntityId('th');
    const now = new Date().toISOString();
    await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Short-lived Grant Thread',
      preview: 'Short-lived Grant Thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });

    const vaultOps = createVaultOperationImplementations({
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
      policyInterception: new PolicyInterception(),
      readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    });

    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const createdSecret = await vaultOps['vault.secret-create'](
          {
            workspaceId,
            displayName: 'Short-lived grant request secret',
            secretKind: 'api-key',
            material: `vault-expiry-check-${randomBytes(8).toString('hex')}`,
          },
          context
        );
        const referenceId = createdSecret.referenceId;
        const requestId = allocateEntityId('ar');
        const shortExpiry = new Date(Date.now() + 250).toISOString();
        const requested = await vaultOps['vault.grant-request'](
          {
            workspaceId,
            threadId,
            requestId,
            terms: {
              ownerScope: 'workspace',
              referenceId,
              lifetime: 'workspace',
              injectionPath: 'gateway-only',
              expiresAt: shortExpiry,
            },
          },
          context
        );
        const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
        const pendingGate = await getGate(dataRoot, target, requestId, {
          actorId: ownerUserId,
          actorAuthority: {
            isDeploymentAdministrator: true,
            policyPermits: true,
            policyVersionId: 'vault-test',
          },
        });
        expect(pendingGate).not.toBeNull();
        await respondGate(dataRoot, target, {
          approvalRequestId: requestId,
          workspaceId,
          threadId,
          turnId: requested.raisingTurnId,
          decision: 'granted',
          actorId: ownerUserId,
          actorAuthority: {
            isDeploymentAdministrator: true,
            policyPermits: true,
            policyVersionId: 'vault-test',
          },
          decidingCredential: localActor,
          requestId: allocateEntityId('cap'),
          expectedUpdatedAt: pendingGate!.updatedAt,
          expectedGeneration: target.generation,
          expectedTurnRevision: 1,
        });

        await new Promise((resolve) => setTimeout(resolve, 350));

        await expect(
          vaultOps['vault.grant-issue'](
            { workspaceId, threadId, approvalRequestId: requestId },
            context
          )
        ).rejects.toMatchObject({ code: 'vault_request_stale', status: 409 });

        const afterRefusal = await getGate(dataRoot, target, requestId, {
          actorId: ownerUserId,
          actorAuthority: {
            isDeploymentAdministrator: true,
            policyPermits: true,
            policyVersionId: 'vault-test',
          },
        });
        expect(afterRefusal?.claim).toBe('unclaimed');
        expect(
          await listVaultGrantsOffMain(dataRoot, { ownerScope: 'workspace', workspaceId })
        ).toHaveLength(0);
      }
    );
  });
});
