import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  auditStorageOperations,
  listServerAuditEvents,
  listWorkspaceAuditEvents,
  prepareAuditEvent,
} from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import { revokeVaultProviderCredential } from '../providers/vault-credential-resolver.js';
import { getGate, respondGate } from '../runtime/gate.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread } from '../runtime/work-history-writes.js';
import { configureOwnedSqlite } from '../storage/control-store-config.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { bindWorkspaceSqlite, type CoreDb, openCoreDb, type WorkspaceDb } from '../storage/db.js';
import { FileWorkerError, fileWorkerVault } from '../storage/file-worker-client.js';
import { userDbPath, workspaceGenerationPath } from '../storage/fs-layout.js';
import { applyMigrations, applyNativeScopeMigrations } from '../storage/migrate.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { makeVaultHistoryInert } from '../storage/vault-portable.js';
import { coreTarget, userTarget, workspaceTarget } from '../storage/workspace-target.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import { recordVaultAdminAuditEvent } from './vault-admin-audit-events.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import * as vaultStorage from './vault-storage.js';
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

vi.mock('../storage/file-worker-client.js', { spy: true });
vi.mock('./vault-storage.js', { spy: true });
vi.mock('./vault-admin-audit-events.js', { spy: true });

/** The file worker makes the next change of this kind, and its answer is lost. */
async function loseAnswerOf(kind: 'store' | 'rotate' | 'revoke'): Promise<void> {
  const { fileWorkerVault: ask } = await vi.importActual<
    typeof import('../storage/file-worker-client.js')
  >('../storage/file-worker-client.js');
  let isLost = false;
  vi.mocked(fileWorkerVault).mockImplementation(async (step, secrets) => {
    const answer = await ask(step, secrets);
    if (step.kind !== kind || isLost) return answer;
    isLost = true;
    throw new FileWorkerError('recovery_required', 'The answer is lost.');
  });
}

type LostRecord =
  | 'createVaultReferenceOffMain'
  | 'advanceVaultReferenceOffMain'
  | 'revokeVaultReferenceOffMain'
  | 'rebindWorkspaceVaultReferenceOffMain'
  | 'createVaultGrantOffMain'
  | 'createVaultGrantCommandOffMain'
  | 'revokeVaultGrantOffMain'
  | 'narrowVaultGrantOffMain'
  | 'narrowVaultGrantCommandOffMain'
  | 'setVaultLoginStateOffMain';
type LostAnswer = 'store' | 'rotate' | 'revoke' | LostRecord;

/** The storage worker makes the next write of this kind, and its answer is lost. */
async function loseRecordOf(write: LostRecord): Promise<void> {
  type Write = (...input: never[]) => Promise<unknown>;
  const real = (await vi.importActual<Record<LostRecord, Write>>('./vault-storage.js'))[write];
  const spies: Record<LostRecord, unknown> = vaultStorage;
  vi.mocked(spies[write] as Write).mockImplementationOnce(async (...input) => {
    await real(...input);
    throw new ControlStoreWorkerError('commit-unknown', 'unknown');
  });
}

const openDbs: Array<{ close(): void }> = [];
const tempRoots: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fileWorkerVault).mockReset();
  vi.mocked(recordVaultAdminAuditEvent).mockReset();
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
  /** Makes every secret that the Workspace has now one that came with an import. */
  asImported: () => void;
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
    asImported: () => makeVaultHistoryInert(wsSqlite),
  };
}

/** A Vault with its administrative, Server MCP and personal operations. */
async function openVaultWorld() {
  const fixture = await setupVaultFixture();
  const { dataRoot, unlockState, context } = fixture;
  const vaultOps = createVaultOperationImplementations({
    coreDb: { dataRoot },
    dataRoot,
    vaultUnlockState: unlockState,
    policyInterception: new PolicyInterception(),
    readRuntimePolicy: () => ({ schemaVersion: 1, statements: [] }),
    stopWorkersOf: async () => {},
    closeMcpCredentialGrants: async () => {},
  });
  const mcpOps = createServerMcpVaultOperationImplementations({
    dataRoot,
    vaultUnlockState: unlockState,
    closeMcpCredentialGrants: async () => {},
  });
  const personal: AdmittedOperationContext = {
    ...context,
    delivery: 'human',
    recheckAdmission: async () => {},
  };
  return { ...fixture, vaultOps, mcpOps, personal };
}

type VaultChangeCase =
  | 'secret-create'
  | 'secret-rotate'
  | 'secret-revoke'
  | 'grant-create'
  | 'grant-revoke'
  | 'grant-narrow'
  | 'provider-api-key-set'
  | 'provider-api-key-set again'
  | 'reference-rebind'
  | 'grant-withdraw'
  | 'login-quarantine'
  | 'login-release'
  | `server-mcp-${'secret-create' | 'secret-rotate' | 'secret-revoke' | 'grant-create' | 'grant-revoke' | 'grant-narrow'}`;

/** Makes what the operation needs, and returns the operation. */
/** The action that the Audit names for a change. */
const auditActionOf = (operation: VaultChangeCase): string => {
  const named: Partial<Record<VaultChangeCase, string>> = {
    'secret-create': 'vault.workspace_create',
    'secret-rotate': 'vault.workspace_rotate',
    'secret-revoke': 'vault.workspace_revoke',
    'grant-create': 'vault.workspace_grant',
    'grant-revoke': 'vault.workspace_revoke-grant',
    'grant-narrow': 'vault.workspace_narrow-grant',
    'provider-api-key-set': 'vault.set_provider_api_key',
    'provider-api-key-set again': 'vault.set_provider_api_key',
    'reference-rebind': 'vault.rebind_workspace_reference',
  };
  return named[operation] ?? `vault.${operation}`;
};

/** Makes what the change needs. `target` is the reference whose material it can replace. */
async function prepareChange(
  world: Awaited<ReturnType<typeof openVaultWorld>>,
  operation: VaultChangeCase
): Promise<{ readonly change: () => Promise<unknown>; readonly target: string }> {
  const {
    dataRoot,
    asImported,
    workspaceId,
    ownerUserId,
    context,
    personal,
    vaultOps,
    mcpOps,
    unlockState,
  } = world;
  const material = 'FAKE-second';
  if (operation.startsWith('server-mcp-')) {
    const requestId = randomUUID;
    const { referenceId } = await mcpOps['vault.server-mcp-secret-create'](
      { requestId: requestId(), material: 'FAKE-first' },
      context
    );
    const { grantId } = await mcpOps['vault.server-mcp-grant-create'](
      { requestId: requestId(), referenceId },
      context
    );
    const changes: Partial<Record<VaultChangeCase, () => unknown>> = {
      'server-mcp-secret-create': () =>
        mcpOps['vault.server-mcp-secret-create']({ requestId: requestId(), material }, context),
      'server-mcp-secret-rotate': () =>
        mcpOps['vault.server-mcp-secret-rotate'](
          { requestId: requestId(), referenceId, material },
          context
        ),
      'server-mcp-secret-revoke': () =>
        mcpOps['vault.server-mcp-secret-revoke']({ requestId: requestId(), referenceId }, context),
      'server-mcp-grant-create': () =>
        mcpOps['vault.server-mcp-grant-create']({ requestId: requestId(), referenceId }, context),
      'server-mcp-grant-revoke': () =>
        mcpOps['vault.server-mcp-grant-revoke']({ requestId: requestId(), grantId }, context),
      'server-mcp-grant-narrow': () =>
        mcpOps['vault.server-mcp-grant-narrow'](
          {
            requestId: requestId(),
            grantId,
            constraints: { targetCapabilityId: 'mcp.list-tools' },
          },
          context
        ),
    };
    return { change: async () => changes[operation]!(), target: referenceId };
  }

  // An imported Workspace knows its secret and has no material for it.
  const unbound = allocateEntityId('vault');
  await createVaultReferenceOffMain(dataRoot, {
    referenceId: unbound,
    ownerScope: 'workspace',
    workspaceId,
    displayName: 'Imported secret',
    secretKind: 'api-key',
    backendKind: 'encrypted-file',
    backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${unbound}`,
  });
  asImported();

  const secret = { workspaceId, secretKind: 'api-key', material: 'FAKE-first' } as const;
  const { referenceId } = await vaultOps['vault.secret-create'](secret, context);
  const asked = { workspaceId, referenceId };
  const { grantId } = await vaultOps['vault.grant-create'](asked, context);
  const setKey = () =>
    vaultOps['vault.provider-api-key-set']({ providerId: 'openai', apiKey: material }, context);
  let target = referenceId;
  if (operation === 'provider-api-key-set again') {
    const isOlder = new Set(
      unlockState
        .backend()
        .knownReferences()
        .map((one) => one.referenceId)
    );
    await setKey();
    const stored = await unlockState.backend().listReferences();
    target = stored.find((one) => !isOlder.has(one.referenceId))!.referenceId;
  }

  const login = allocateEntityId('vault');
  await createVaultReferenceOffMain(dataRoot, {
    referenceId: login,
    ownerScope: 'user',
    userId: ownerUserId,
    displayName: 'Codex harness Login',
    secretKind: 'codex-auth-json',
    backendKind: 'encrypted-file',
    backendLocator: `encrypted-file://user/${ownerUserId}/vault/${login}`,
    login: { provider: 'codex', accountId: 'FAKE-account', quarantined: false },
  });
  const shared = allocateEntityId('grant');
  await createVaultGrantOffMain(dataRoot, {
    grantId: shared,
    vaultReferenceId: login,
    ownerScope: 'workspace',
    workspaceId,
    allowedInjectionPaths: ['runtime-file'],
    lifetime: 'workspace',
    subjectSummary: 'Shared Login',
  });
  if (operation === 'login-release')
    await vaultOps['vault.login-quarantine']({ referenceId: login }, personal);

  const changes: Partial<Record<VaultChangeCase, () => unknown>> = {
    'secret-create': () => vaultOps['vault.secret-create'](secret, context),
    'secret-rotate': () => vaultOps['vault.secret-rotate']({ ...asked, material }, context),
    'secret-revoke': () => vaultOps['vault.secret-revoke'](asked, context),
    'grant-create': () => vaultOps['vault.grant-create'](asked, context),
    'grant-revoke': () => vaultOps['vault.grant-revoke']({ workspaceId, grantId }, context),
    'grant-narrow': () =>
      vaultOps['vault.grant-narrow'](
        { workspaceId, grantId, constraints: { targetCapabilityId: 'mcp.list-tools' } },
        context
      ),
    'provider-api-key-set': setKey,
    'provider-api-key-set again': setKey,
    'reference-rebind': () =>
      vaultOps['vault.reference-rebind'](
        {
          workspaceId,
          referenceId: unbound,
          materialBase64: Buffer.from(material).toString('base64'),
        },
        context
      ),
    'grant-withdraw': () =>
      vaultOps['vault.grant-withdraw']({ workspaceId, grantId: shared }, personal),
    'login-quarantine': () => vaultOps['vault.login-quarantine']({ referenceId: login }, personal),
    'login-release': () => vaultOps['vault.login-release']({ referenceId: login }, personal),
  };
  return { change: async () => changes[operation]!(), target };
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

  /*
   * Every operation that changes the Vault, against each answer that can be lost: the step is made and
   * Core does not learn it. The caller gets the recovery-required error of docs/core/protocol.md, and
   * docs/core/evidence.md asks for the record of the decision. A record that is written together with
   * its change says "succeeded", because it exists only when the change does.
   */
  it.each<[operation: VaultChangeCase, lost: LostAnswer, recorded: string[]]>([
    ['secret-create', 'store', ['unknown']],
    ['secret-create', 'createVaultReferenceOffMain', ['unknown']],
    ['secret-rotate', 'rotate', ['unknown']],
    ['secret-rotate', 'advanceVaultReferenceOffMain', ['unknown']],
    ['secret-revoke', 'revoke', ['unknown']],
    ['secret-revoke', 'revokeVaultReferenceOffMain', ['unknown']],
    ['grant-create', 'createVaultGrantOffMain', ['unknown']],
    ['grant-revoke', 'revokeVaultGrantOffMain', ['unknown']],
    ['grant-narrow', 'narrowVaultGrantOffMain', ['succeeded']],
    ['provider-api-key-set', 'store', ['unknown']],
    ['provider-api-key-set', 'createVaultReferenceOffMain', ['unknown']],
    ['provider-api-key-set again', 'rotate', ['unknown']],
    ['provider-api-key-set again', 'advanceVaultReferenceOffMain', ['unknown']],
    ['reference-rebind', 'store', ['unknown']],
    ['reference-rebind', 'rebindWorkspaceVaultReferenceOffMain', ['unknown']],
    ['grant-withdraw', 'revokeVaultGrantOffMain', ['unknown']],
    ['login-quarantine', 'setVaultLoginStateOffMain', ['unknown']],
    ['login-release', 'setVaultLoginStateOffMain', ['unknown']],
    // The first record says that the storage of this secret started.
    ['server-mcp-secret-create', 'store', ['unknown']],
    ['server-mcp-secret-create', 'createVaultReferenceOffMain', ['unknown', 'succeeded']],
    ['server-mcp-secret-rotate', 'rotate', ['unknown']],
    ['server-mcp-secret-rotate', 'advanceVaultReferenceOffMain', ['succeeded']],
    ['server-mcp-secret-revoke', 'revoke', ['succeeded']],
    ['server-mcp-secret-revoke', 'revokeVaultReferenceOffMain', ['succeeded']],
    ['server-mcp-grant-create', 'createVaultGrantCommandOffMain', ['succeeded']],
    ['server-mcp-grant-revoke', 'revokeVaultGrantOffMain', ['succeeded']],
    ['server-mcp-grant-narrow', 'narrowVaultGrantCommandOffMain', ['succeeded']],
  ])(
    '%s: a lost answer of %s is unknown to the caller, and is recorded as %j',
    async (operation, lost, recorded) => {
      const world = await openVaultWorld();
      const { dataRoot, ownerUserId, workspaceId, localActor, unlockState } = world;
      await withWorkerWorkspaceMembership(
        { dataRoot },
        { mode: 'all', actor: localActor },
        async () => {
          const { change, target } = await prepareChange(world, operation);
          const audits = async () => {
            const personal = existsSync(userDbPath(dataRoot, ownerUserId))
              ? await getCoreStorageClient(dataRoot).read(
                  userTarget(dataRoot, ownerUserId),
                  auditStorageOperations.ops.list,
                  { dbKey: userTarget(dataRoot, ownerUserId).dbKey, caller: CORE_CALLER }
                )
              : [];
            return [
              ...(await listServerAuditEvents(dataRoot, CORE_CALLER)),
              ...(await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER)),
              // The Policy decision of a personal operation has a record of its own.
              ...personal.filter(({ action }) => action !== 'permission.decision'),
            ];
          };
          const before = new Set((await audits()).map(({ id }) => id));
          const secrets = await unlockState.backend().listReferences();
          const file = ['store', 'rotate', 'revoke'].find((kind) => kind === lost);
          if (file) await loseAnswerOf(file as 'store' | 'rotate' | 'revoke');
          else await loseRecordOf(lost as LostRecord);

          const failure = await change().then(
            () => null,
            (error: unknown) => error
          );
          expect(failure).toMatchObject({
            code: operation.startsWith('provider-api-key-set')
              ? 'provider_api_key_recovery_required'
              : 'recovery_required',
            status: 409,
          });
          expect(String(failure)).not.toContain('FAKE-');
          // A person who withdraws a credential learns that the same request makes sure of it.
          if (/^(secret|grant)-(revoke|withdraw)|quarantine/.test(operation) && !file)
            expect(String(failure)).toContain('Send the same request again');

          const added = (await audits()).filter(({ id }) => !before.has(id));
          const action = auditActionOf(operation);
          expect(added.map((event) => `${event.action} ${event.outcome}`).sort()).toEqual(
            recorded.map((outcome) => `${action} ${outcome}`).sort()
          );
          // Nothing is undone on a guess, and no file step runs for a withdrawal that may not be stored.
          const stored = await unlockState.backend().listReferences();
          const isStored = /secret-create|key-set$|rebind/.test(operation);
          expect(stored).toHaveLength(secrets.length + (isStored ? 1 : 0));
          expect(stored.filter(({ revoked }) => revoked)).toHaveLength(lost === 'revoke' ? 1 : 0);
          // The new material of a rotation stays, and no other secret changes.
          const isRotation = /rotate|again/.test(operation);
          for (const { referenceId, currentVersion } of secrets)
            expect(
              stored.find((one) => one.referenceId === referenceId)?.currentVersion,
              referenceId === target ? 'the changed secret' : 'another secret'
            ).toBe(currentVersion + (isRotation && referenceId === target ? 1 : 0));
        }
      );
    }
  );

  it('keeps one record of a change whose last record may be missing, and says that it is made', async () => {
    const { dataRoot, workspaceId, localActor, context, unlockState } = await setupVaultFixture();
    const vaultOps = createVaultOperationImplementations({
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
    });
    const real = await vi.importActual<typeof import('./vault-admin-audit-events.js')>(
      './vault-admin-audit-events.js'
    );
    vi.mocked(recordVaultAdminAuditEvent).mockImplementationOnce(async (event) => {
      await real.recordVaultAdminAuditEvent(event);
      throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    });
    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        await expect(
          vaultOps['vault.secret-create'](
            { workspaceId, secretKind: 'api-key', material: 'FAKE-first' },
            context
          )
        ).rejects.toMatchObject({
          code: 'recovery_required',
          message: expect.stringContaining('was made'),
        });
        const events = await listServerAuditEvents(dataRoot, CORE_CALLER);
        expect(events.filter(({ action }) => action === 'vault.workspace_create')).toMatchObject([
          { outcome: 'succeeded' },
        ]);
      }
    );
  });

  it('keeps both causes for the operator when an unknown change cannot be recorded either', async () => {
    const { dataRoot, workspaceId, localActor, context, unlockState } = await setupVaultFixture();
    const vaultOps = createVaultOperationImplementations({
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
    });
    const unrecorded = new Error('The Audit cannot be written.');
    await loseAnswerOf('store');
    vi.mocked(recordVaultAdminAuditEvent).mockRejectedValueOnce(unrecorded);
    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const failure = await vaultOps['vault.secret-create'](
          { workspaceId, secretKind: 'api-key', material: 'FAKE-first' },
          context
        ).then(
          () => null,
          (error: unknown) => error as Error
        );
        expect(failure).toMatchObject({ code: 'recovery_required', status: 409 });
        const { errors } = (failure as Error).cause as AggregateError;
        expect(errors).toHaveLength(2);
        expect(errors[1]).toBe(unrecorded);
      }
    );
  });

  it('says that nobody knows whether the key of a removed provider was revoked', async () => {
    const { dataRoot, localActor, context, unlockState } = await setupVaultFixture();
    const vaultOps = createVaultOperationImplementations({
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
    });
    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        await vaultOps['vault.provider-api-key-set'](
          { providerId: 'openai', apiKey: 'FAKE-key' },
          context
        );
        const [key] = await unlockState.backend().listReferences();
        await loseAnswerOf('revoke');
        await expect(
          revokeVaultProviderCredential(
            { coreDb: { dataRoot }, vaultBackend: () => unlockState.backend() },
            `vault://${key?.referenceId}`
          )
        ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      }
    );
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
