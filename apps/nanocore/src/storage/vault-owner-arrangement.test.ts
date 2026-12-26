import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listServerAuditEvents, listWorkspaceAuditEvents } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { createGate, getGate, respondGate } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { PolicyInterception } from '../policy/interception.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import { createServerMcpVaultOperationImplementations } from '../vault/server-mcp-vault-operations.js';
import { checkVaultGrantCommandIntentAsync } from '../vault/vault-grant-requests.js';
import { createVaultOperationImplementations } from '../vault/vault-operation-implementations.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import {
  advanceVaultReferenceOffMain,
  changeVaultCredentialWriterOffMain,
  createVaultGrantOffMain,
  createVaultInjectionPlanOffMain,
  createVaultInjectionReceiptOffMain,
  createVaultReferenceOffMain,
  getVaultInjectionPlanOffMain,
  getVaultInjectionReceiptOffMain,
  getVaultReferenceOffMain,
  listVaultGrantsOffMain,
  revokeVaultGrantOffMain,
  revokeVaultReferenceOffMain,
  sealWorkspaceVaultOffMain,
  vaultStorageOperations,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { configureOwnedSqlite } from './control-store-config.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
} from './core-write-entry.js';
import { bindWorkspaceSqlite, type CoreDb, openCoreDb, type WorkspaceDb } from './db.js';
import { workspaceGenerationPath } from './fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations } from './migrate.js';
import { CORE_CALLER } from './storage-caller.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const openDbs: Array<{ close(): void }> = [];
const tempRoots: string[] = [];
const cleanups: (() => void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // The case already closed this handle so a restart could checkpoint.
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
  /** Makes every secret that the Workspace has now one that came with an import. */
  asImported: () => void;
}> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-vault-contract-'));
  tempRoots.push(dataRoot);
  cleanups.push(registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY));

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
    modelRole: null,
    actor: localActor,
    actorRef: { kind: 'user', id: ownerUserId },
    caller: { kind: 'user', userId: ownerUserId, isDeploymentAdministrator: true },
    scope: { kind: 'workspace', workspaceId },
  };
  const unlockState = createVaultUnlockState({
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
    asImported: () => makeVaultHistoryInert(wsSqlite),
  };
}

describe('Vault rows only the storage owner can arrange', () => {
  it('seals active Workspace Vault plans, receipts, and run-bound tokens atomically (RG-B5)', async () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const planId = `plan_${randomUUID()}`;
    const receiptId = `receipt_${randomUUID()}`;
    const tokenId = allocateEntityId('tok');
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      sealed: fixtureMaterial(
        { ownerScope: 'workspace', workspaceId: workspaceId },
        referenceId,
        1
      ),
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Sealed key',
      secretKind: 'api-key',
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
      now: () => now,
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
      await setupVaultFixture();
    const secretValue = `vault-tier1-secret-${randomBytes(12).toString('hex')}`;
    const rotatedValue = `vault-tier1-rotated-${randomBytes(12).toString('hex')}`;

    const vaultOps = createVaultOperationImplementations({
      runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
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
        const wsList = await vaultOps['vault.reference-list']({ workspaceId });
        replies.push(wsList);
        expect(wsList.items.some((item) => item.referenceId === wsRef.referenceId)).toBe(true);

        const wsGrant = await vaultOps['vault.grant-create'](
          { workspaceId, referenceId: wsRef.referenceId },
          context
        );
        replies.push(wsGrant);
        const wsGrants = await vaultOps['vault.grant-list']({ workspaceId });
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
      await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const requestId = allocateEntityId('ar');
    const now = new Date().toISOString();

    await unlockState.backend().store(
      {
        referenceId,
        material: `intent-secret-${randomBytes(8).toString('hex')}`,
        metadata: { ownerScope: 'workspace', workspaceId },
      },
      async (_version, sealed) =>
        (
          await createVaultReferenceOffMain(dataRoot, {
            sealed,
            actor: { kind: 'system', id: 'core', responsibleUserId: null },
            referenceId,
            ownerScope: 'workspace',
            workspaceId,
            displayName: 'Intent key',
            secretKind: 'api-key',
          })
        ).reference
    );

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
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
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
  it('lists pending grant requests, executes approved vault.grant-issue once via runApprovedCommand, and gives a repeat the first answer (B1)', async () => {
    const {
      dataRoot,
      coreDb,
      workspaceDb,
      workspaceId,
      ownerUserId,
      localActor,
      context,
      unlockState,
      masterKey,
    } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const threadId = allocateEntityId('th');
    const now = new Date().toISOString();
    await unlockState.backend().store(
      {
        referenceId,
        material: `b1-secret-${randomBytes(8).toString('hex')}`,
        metadata: { ownerScope: 'workspace', workspaceId },
      },
      async (_version, sealed) =>
        (
          await createVaultReferenceOffMain(dataRoot, {
            sealed,
            actor: { kind: 'system', id: 'core', responsibleUserId: null },
            referenceId,
            ownerScope: 'workspace',
            workspaceId,
            displayName: 'Reviewed grant key',
            secretKind: 'api-key',
          })
        ).reference
    );
    await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Reviewed Grant Thread',
      preview: 'Reviewed Grant Thread',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });

    const vaultOps = createVaultOperationImplementations({
      runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
      policyInterception: new PolicyInterception(),
      readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    });
    const coreSpy = vi.spyOn(coreDb.sqlite, 'prepare');
    const wsSpy = vi.spyOn(workspaceDb.sqlite, 'prepare');

    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const requestId = allocateEntityId('ar');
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
            },
          },
          context
        );
        expect(requested.approvalRequestId).toBe(requestId);
        expect(requested.state).toBe('pending');

        // Listing returns the existing request (verifies listGates workspaceId argument).
        const listed = await vaultOps['vault.grant-request-list'](
          { workspaceId, threadId },
          context
        );
        expect(listed.items).toHaveLength(1);
        expect(listed.items[0]?.approvalRequestId).toBe(requestId);
        const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });

        // Duplicate submission while a matching pending Gate exists dedupes via listGates.
        const deduped = await vaultOps['vault.grant-request'](
          {
            workspaceId,
            threadId,
            requestId: allocateEntityId('ar'),
            terms: {
              ownerScope: 'workspace',
              referenceId,
              lifetime: 'workspace',
              injectionPath: 'gateway-only',
            },
          },
          context
        );
        expect(deduped.approvalRequestId).toBe(requestId);

        // Approve the person-initiated request (whose raising Turn already completed) with decidingCredential.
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

        // A locked Vault refuses before claiming the approval so unlocking still succeeds.
        unlockState.lock();
        await expect(
          vaultOps['vault.grant-issue'](
            { workspaceId, threadId, approvalRequestId: requestId },
            context
          )
        ).rejects.toMatchObject({ code: 'vault_backend_not_available', status: 423 });

        await unlockState.unlock({ masterKey });
        const issued = await vaultOps['vault.grant-issue'](
          { workspaceId, threadId, approvalRequestId: requestId },
          context
        );
        expect(issued.claim).toBe('finished');
        expect(issued.disposition).toBe('approved-executed');
        expect(issued.grantId).toBeTruthy();
        expect(issued.effect.status).toBe('available');

        const grants = await listVaultGrantsOffMain(dataRoot, {
          ownerScope: 'workspace',
          workspaceId,
        });
        expect(grants).toHaveLength(1);
        expect(grants[0]?.grantId).toBe(issued.grantId);
        expect(grants[0]?.approvalId).toBe(requestId);
        expect(grants[0]?.policyDecisionId).toBeTruthy();

        // A second issue on the same approval gives the first answer and creates no second grant.
        await expect(
          vaultOps['vault.grant-issue'](
            { workspaceId, threadId, approvalRequestId: requestId },
            context
          )
        ).resolves.toEqual(issued);
        expect(
          await listVaultGrantsOffMain(dataRoot, { ownerScope: 'workspace', workspaceId })
        ).toHaveLength(1);

        // An approval decided without decidingCredential fails closed as unverifiable (no fallback).
        const missingCredTurnId = allocateEntityId('tu');
        const missingCredRequestId = allocateEntityId('ar');
        const history = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
        await createTurn(history, {
          turn: {
            id: missingCredTurnId,
            owner: { kind: 'workspace', workspaceId },
            threadId,
            triggerActor: { kind: 'user', id: ownerUserId },
            error: null,
            configVersion: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
          },
          preview: 'Grant request missing deciding credential',
          start: true,
        });
        const missingCredGate = await createGate(dataRoot, target, {
          requestId: missingCredRequestId,
          workspaceId,
          threadId,
          raisingTurnId: missingCredTurnId,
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
            title: 'Credential-use grant requested',
            description: 'Review exact terms.',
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
        await respondGate(dataRoot, target, {
          approvalRequestId: missingCredRequestId,
          workspaceId,
          threadId,
          turnId: missingCredTurnId,
          decision: 'granted',
          actorId: ownerUserId,
          actorAuthority: {
            isDeploymentAdministrator: true,
            policyPermits: true,
            policyVersionId: 'vault-test',
          },
          requestId: allocateEntityId('cap'),
          expectedUpdatedAt: missingCredGate.updatedAt,
          expectedGeneration: target.generation,
          expectedTurnRevision: 1,
        });
        await expect(
          vaultOps['vault.grant-issue'](
            { workspaceId, threadId, approvalRequestId: missingCredRequestId },
            context
          )
        ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
        const afterUnverifiable = await getGate(dataRoot, target, missingCredRequestId, {
          actorId: ownerUserId,
          actorAuthority: {
            isDeploymentAdministrator: true,
            policyPermits: true,
            policyVersionId: 'vault-test',
          },
        });
        expect(afterUnverifiable?.claim).toBe('unclaimed');
        expect(
          await listVaultGrantsOffMain(dataRoot, { ownerScope: 'workspace', workspaceId })
        ).toHaveLength(1);
      }
    );

    expect(coreSpy).not.toHaveBeenCalled();
    expect(wsSpy).not.toHaveBeenCalled();
    void unlockState;
  });
  it('issues no grant when the person who asked signed out while the Policy decided', async () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId, unlockState } = await setupVaultFixture();
    const owner = { ownerScope: 'workspace', workspaceId } as const;
    const administratorId = allocateEntityId('usr');
    const sessionId = randomUUID();
    const nowMs = Date.now();
    coreDb.sqlite
      .prepare(
        `INSERT INTO users (
           id, display_name, email, email_verified, image, created_at, updated_at, kind, status
         ) VALUES (?, 'Administrator', ?, 1, NULL, ?, ?, 'local', 'active')`
      )
      .run(administratorId, `${administratorId}@local.openkit.invalid`, nowMs, nowMs);
    coreDb.sqlite
      .prepare(
        `INSERT INTO session (id, user_id, token, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(sessionId, ownerUserId, randomUUID(), nowMs + 3_600_000, nowMs, nowMs);
    // The seeded owner is a local person. Only a person of a server has a session.
    coreDb.sqlite.prepare("UPDATE users SET kind = 'server' WHERE id = ?").run(ownerUserId);
    const administrator: Actor = { kind: 'local', userId: administratorId };
    const requester: Actor = { kind: 'session', userId: ownerUserId, sessionId };
    const contextOf = (actor: Actor, isAdministrator: boolean): AdmittedOperationContext => ({
      kind: 'public',
      modelRole: null,
      actor,
      actorRef: { kind: 'user', id: actor.userId },
      caller: {
        kind: 'user',
        userId: actor.userId,
        isDeploymentAdministrator: isAdministrator,
      },
      scope: { kind: 'workspace', workspaceId },
    });

    const referenceId = allocateEntityId('vault');
    const threadId = allocateEntityId('th');
    const now = new Date(nowMs).toISOString();
    await unlockState.backend().store(
      { referenceId, material: `fixture-secret-${randomUUID()}`, metadata: owner },
      async (_version, sealed) =>
        (
          await createVaultReferenceOffMain(dataRoot, {
            sealed,
            actor: { kind: 'system', id: 'core', responsibleUserId: null },
            ...{ referenceId, ...owner },
            displayName: 'Key',
            secretKind: 'api-key',
          })
        ).reference
    );
    await createThread(workspaceHistory(dataRoot, workspaceId, CORE_CALLER), {
      id: threadId,
      owner: { kind: 'workspace', workspaceId },
      name: 'Grant',
      preview: 'Grant',
      status: 'active',
      entryPath: 'conversation',
      visibility: 'workspace',
      createdAt: now,
      updatedAt: now,
    });

    let signsOut = false;
    const policyInterception = new PolicyInterception();
    const decide = policyInterception.decide.bind(policyInterception);
    vi.spyOn(policyInterception, 'decide').mockImplementation(async (input) => {
      const decision = await decide(input);
      if (signsOut) coreDb.sqlite.prepare('DELETE FROM session WHERE id = ?').run(sessionId);
      return decision;
    });
    const vaultOps = createVaultOperationImplementations({
      runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
      policyInterception,
      readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    });
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    /** Asks as the owner of the Workspace, and lets the administrator approve and issue. */
    const issueRequested = async () => {
      const requestId = allocateEntityId('ar');
      const terms = {
        ownerScope: 'workspace' as const,
        referenceId,
        lifetime: 'workspace' as const,
        injectionPath: 'gateway-only' as const,
      };
      const { raisingTurnId } = await withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'workspace', workspaceId, actor: requester, memberUserIds: [ownerUserId] },
        () =>
          vaultOps['vault.grant-request'](
            { workspaceId, threadId, requestId, terms },
            contextOf(requester, false)
          )
      );
      const actorAuthority = {
        isDeploymentAdministrator: true,
        policyPermits: true,
        policyVersionId: 'vault-test',
      };
      const caller = { actorId: administratorId, actorAuthority };
      const gate = await getGate(dataRoot, target, requestId, caller);
      await respondGate(dataRoot, target, {
        ...{ workspaceId, threadId, turnId: raisingTurnId, ...caller },
        approvalRequestId: requestId,
        decision: 'granted',
        decidingCredential: administrator,
        requestId: allocateEntityId('cap'),
        expectedUpdatedAt: gate!.updatedAt,
        expectedGeneration: target.generation,
        expectedTurnRevision: 1,
      });
      return withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'all', actor: administrator },
        () =>
          vaultOps['vault.grant-issue'](
            { workspaceId, threadId, approvalRequestId: requestId },
            contextOf(administrator, true)
          )
      );
    };

    const { grantId } = await issueRequested();
    signsOut = true;
    await expect(issueRequested()).rejects.toMatchObject({ status: 403 });
    expect((await listVaultGrantsOffMain(dataRoot, owner)).map((grant) => grant.grantId)).toEqual([
      grantId,
    ]);
    const events = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    const issued = events.filter(
      ({ action, outcome }) => action === 'vault.grant-issue' && outcome === 'succeeded'
    );
    expect(issued).toHaveLength(1);
  });
  it('allocates genuine UUIDv7 grant IDs via receipt.allocatedIdField and rejects expired-receipt replays on prior effect (round 2 A3)', async () => {
    const { dataRoot, coreDb, localActor, context, unlockState } = await setupVaultFixture();
    const serverMcpOps = createServerMcpVaultOperationImplementations({
      dataRoot,
      vaultUnlockState: unlockState,
    });

    const extractUuidV7Ms = (entityId: string): number => {
      const uuidPart = entityId.slice('grant_'.length).replace(/-/g, '');
      expect(entityId.split('_')[1]?.[14]).toBe('7');
      return Number.parseInt(uuidPart.slice(0, 12), 16);
    };

    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const refA = await serverMcpOps['vault.server-mcp-secret-create'](
          {
            requestId: randomUUID(),
            material: `mcp-a-${randomBytes(8).toString('hex')}`,
          },
          context
        );
        const refB = await serverMcpOps['vault.server-mcp-secret-create'](
          {
            requestId: randomUUID(),
            material: `mcp-b-${randomBytes(8).toString('hex')}`,
          },
          context
        );

        const requestId = randomUUID();
        const beforeCreate = Date.now();
        const created = await serverMcpOps['vault.server-mcp-grant-create'](
          { referenceId: refA.referenceId, requestId },
          context
        );
        const afterCreate = Date.now();
        const createdMs = extractUuidV7Ms(created.grantId);
        expect(createdMs).toBeGreaterThanOrEqual(beforeCreate - 5_000);
        expect(createdMs).toBeLessThanOrEqual(afterCreate + 5_000);

        // Exact replay returns the same allocated grantId without creating a second grant.
        const replayed = await serverMcpOps['vault.server-mcp-grant-create'](
          { referenceId: refA.referenceId, requestId },
          context
        );
        expect(replayed.grantId).toBe(created.grantId);
        expect((await serverMcpOps['vault.server-mcp-grant-list']({}, context)).items).toHaveLength(
          1
        );

        // Conflicting input on the same requestId refuses 409 idempotency_key_conflict.
        await expect(
          serverMcpOps['vault.server-mcp-grant-create'](
            { referenceId: refB.referenceId, requestId },
            context
          )
        ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

        // Narrowing allocates a genuine UUIDv7 replacement grantId and replays identically.
        const narrowRequestId = randomUUID();
        const beforeNarrow = Date.now();
        const narrowed = await serverMcpOps['vault.server-mcp-grant-narrow'](
          {
            grantId: created.grantId,
            requestId: narrowRequestId,
            constraints: { targetAgentId: 'agent-alpha' },
          },
          context
        );
        const afterNarrow = Date.now();
        const narrowedMs = extractUuidV7Ms(narrowed.grant.grantId);
        expect(narrowedMs).toBeGreaterThanOrEqual(beforeNarrow - 5_000);
        expect(narrowedMs).toBeLessThanOrEqual(afterNarrow + 5_000);
        const replayedNarrow = await serverMcpOps['vault.server-mcp-grant-narrow'](
          {
            grantId: created.grantId,
            requestId: narrowRequestId,
            constraints: { targetAgentId: 'agent-alpha' },
          },
          context
        );
        expect(replayedNarrow.grant.grantId).toBe(narrowed.grant.grantId);

        // Expiring the receipt (exact 7-day default TTL window in the past) refuses 409 recovery_required via subject/audit prior-effect check.
        coreDb.sqlite
          .prepare(
            "UPDATE idempotency_requests SET created_at = '2000-01-01T00:00:00.000Z', expires_at = '2000-01-08T00:00:00.000Z' WHERE request_id = ?"
          )
          .run(requestId);
        await expect(
          serverMcpOps['vault.server-mcp-grant-create'](
            { referenceId: refA.referenceId, requestId },
            context
          )
        ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      }
    );
  });
  it('enforces delayed revocation, secret rotation, and Workspace seal via readsOwnerOf/ownerTx with zero server_settings fences (round 2 A4)', async () => {
    const { dataRoot, coreDb, workspaceId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantRevokeId = allocateEntityId('grant');
    const grantRotateId = allocateEntityId('grant');
    const grantSealId = allocateEntityId('grant');
    const now = new Date().toISOString();

    await createVaultReferenceOffMain(dataRoot, {
      sealed: fixtureMaterial(
        { ownerScope: 'workspace', workspaceId: workspaceId },
        referenceId,
        1
      ),
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Cross-DB live-view secret',
      secretKind: 'api-key',
    });
    for (const grantId of [grantRevokeId, grantRotateId, grantSealId]) {
      await createVaultGrantOffMain(dataRoot, {
        grantId,
        vaultReferenceId: referenceId,
        ownerScope: 'workspace',
        workspaceId,
        allowedInjectionPaths: ['gateway-only'],
        lifetime: 'workspace',
      });
    }
    const wsTarget = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
    const origin = {
      scope: 'workspace' as const,
      id: workspaceId,
      generation: wsTarget.generation,
    };

    // 1. Delayed revocation: revoke in Workspace DB, then attempt direct Core planCreate -> refused via ctx.ownerTx.
    await revokeVaultGrantOffMain(dataRoot, {
      actor: { kind: 'system', id: 'core', responsibleUserId: null },
      grantId: grantRevokeId,
      owner: { ownerScope: 'workspace', workspaceId },
      now,
    });
    await expect(
      getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        vaultStorageOperations.ops.planCreate,
        {
          planId: `plan_${randomUUID()}`,
          grantId: grantRevokeId,
          grantOrigin: origin,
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

    // 2. Secret rotation: plan at v1, rotate Workspace reference to v2, then receipt at v1 refuses via ctx.ownerTx.
    const rotatePlanId = `plan_${randomUUID()}`;
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId: rotatePlanId,
      grantId: grantRotateId,
      grantOwner: { ownerScope: 'workspace', workspaceId },
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now: () => now,
    });
    await advanceVaultReferenceOffMain(dataRoot, {
      sealed: fixtureMaterial({ ownerScope: 'workspace', workspaceId }, referenceId, 2),
      referenceId,
      owner: { ownerScope: 'workspace', workspaceId },
      currentVersion: 2,
      expectedWriterGeneration: 0,
      now: () => now,
    });
    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId: `receipt_${randomUUID()}`,
        planId: rotatePlanId,
        grantId: grantRotateId,
        capabilityCallId: allocateEntityId('cap'),
        backendSummary: 'encrypted-file',
        injectedAt: now,
        revocationStatus: 'active',
        expectedVersion: 1,
      })
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });

    // 3. Workspace seal/archive: plan before seal, move Workspace off active + seal, then delayed plan & receipt both refuse via missing ownerTx / registry state.
    const sealPlanId = `plan_${randomUUID()}`;
    await createVaultInjectionPlanOffMain(dataRoot, {
      planId: sealPlanId,
      grantId: grantSealId,
      grantOwner: { ownerScope: 'workspace', workspaceId },
      injectionVisibility: 'gateway-only',
      expirationBehavior: 'fail-closed',
      revocationBehavior: 'immediate-revoke',
      redactionRule: 'no-secret-material',
      backendCapabilityRequirement: 'gateway',
      now: () => now,
    });
    coreDb.sqlite
      .prepare("UPDATE workspace_registry SET lifecycle_state = 'archived' WHERE workspace_id = ?")
      .run(workspaceId);
    await sealWorkspaceVaultOffMain(dataRoot, workspaceId, now);

    await expect(
      getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        vaultStorageOperations.ops.planCreate,
        {
          planId: `plan_${randomUUID()}`,
          grantId: grantSealId,
          grantOrigin: origin,
          materialVersion: 2,
          injectionVisibility: 'gateway-only',
          expirationBehavior: 'fail-closed',
          revocationBehavior: 'immediate-revoke',
          redactionRule: 'no-secret-material',
          backendCapabilityRequirement: 'gateway',
          now,
        }
      )
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });

    await expect(
      createVaultInjectionReceiptOffMain(dataRoot, {
        receiptId: `receipt_${randomUUID()}`,
        planId: sealPlanId,
        grantId: grantSealId,
        capabilityCallId: allocateEntityId('cap'),
        backendSummary: 'encrypted-file',
        injectedAt: now,
        revocationStatus: 'active',
        expectedVersion: 2,
      })
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });

    // Also verify missing ownerTx (Workspace with no active_db_generation) fails closed.
    coreDb.sqlite
      .prepare(
        "UPDATE workspace_registry SET lifecycle_state = 'deleted', active_db_generation = NULL WHERE workspace_id = ?"
      )
      .run(workspaceId);
    await expect(
      getCoreStorageClient(dataRoot).write(
        coreTarget(dataRoot),
        vaultStorageOperations.ops.planCreate,
        {
          planId: `plan_${randomUUID()}`,
          grantId: grantSealId,
          grantOrigin: origin,
          materialVersion: 2,
          injectionVisibility: 'gateway-only',
          expirationBehavior: 'fail-closed',
          revocationBehavior: 'immediate-revoke',
          redactionRule: 'no-secret-material',
          backendCapabilityRequirement: 'gateway',
          now,
        }
      )
    ).rejects.toMatchObject({ code: 'vault_grant_not_active', status: 409 });

    // Assert zero custom vault.supply.* fences were written to server_settings.
    const fenceRows = coreDb.sqlite
      .prepare("SELECT key FROM server_settings WHERE key LIKE 'vault.%'")
      .all();
    expect(fenceRows).toEqual([]);
  });
  it('retains delegated credential-family writer across storage worker restart and refuses rotation with credential_family_busy (family 16)', async () => {
    const { dataRoot, coreDb, workspaceDb, workspaceId, localActor, context, unlockState } =
      await setupVaultFixture();
    // Close test-only fixture handles so clean-at-rest restart can checkpoint and close WAL files.
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    const vaultOps = createVaultOperationImplementations({
      runtimeConfigManager: createRuntimeConfigManager({ dataRoot }),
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
        const created = await vaultOps['vault.secret-create'](
          {
            workspaceId,
            secretKind: 'http-bearer',
            material: `provider-root-v1-${randomBytes(8).toString('hex')}`,
          },
          context
        );

        const receiptId = `receipt_${randomUUID()}`;
        const delegated = await changeVaultCredentialWriterOffMain(dataRoot, {
          referenceId: created.referenceId,
          owner: { ownerScope: 'workspace', workspaceId },
          action: 'delegate',
          receiptId,
          expectedGeneration: 0,
          expectedVersion: 1,
        });
        expect(delegated.credentialWriter).toEqual({
          generation: 1,
          mode: 'gateway',
          holder: receiptId,
          state: 'pending',
        });

        // Simulate a Core restart by shutting down the storage worker completely.
        await shutdownCoreStorageClient(dataRoot);

        const afterRestart = await getVaultReferenceOffMain(
          dataRoot,
          { ownerScope: 'workspace', workspaceId },
          created.referenceId
        );
        expect(afterRestart?.credentialWriter).toEqual({
          generation: 1,
          mode: 'gateway',
          holder: receiptId,
          state: 'pending',
        });

        // Both public rotation and direct owner advance must refuse 409 credential_family_busy after restart.
        await expect(
          vaultOps['vault.secret-rotate'](
            {
              workspaceId,
              referenceId: created.referenceId,
              material: `provider-root-v2-${randomBytes(8).toString('hex')}`,
            },
            context
          )
        ).rejects.toMatchObject({ code: 'credential_family_busy', status: 409 });

        await expect(
          advanceVaultReferenceOffMain(dataRoot, {
            sealed: fixtureMaterial(
              { ownerScope: 'workspace', workspaceId },
              created.referenceId,
              2
            ),
            referenceId: created.referenceId,
            owner: { ownerScope: 'workspace', workspaceId },
            currentVersion: 2,
            expectedWriterGeneration: 1,
          })
        ).rejects.toMatchObject({ code: 'credential_family_busy', status: 409 });

        // Releasing the unsent delegation survives restart and restores Core rotation.
        await changeVaultCredentialWriterOffMain(dataRoot, {
          referenceId: created.referenceId,
          owner: { ownerScope: 'workspace', workspaceId },
          action: 'release',
          receiptId,
          expectedGeneration: 1,
          expectedVersion: 1,
          neverSentReceiptId: receiptId,
        });
        await shutdownCoreStorageClient(dataRoot);

        const rotated = await vaultOps['vault.secret-rotate'](
          {
            workspaceId,
            referenceId: created.referenceId,
            material: `provider-root-v2-${randomBytes(8).toString('hex')}`,
          },
          context
        );
        expect(rotated.currentVersion).toBe(2);
      }
    );
  });
});
