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
import { createGate, getGate, respondGate } from '../runtime/gate.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { createThread, createTurn } from '../runtime/work-history-writes.js';
import { configureOwnedSqlite } from '../storage/control-store-config.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
  shutdownCoreStorageClient,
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
import { checkVaultGrantCommandIntentAsync } from './vault-grant-requests.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import * as vaultStorage from './vault-storage.js';
import {
  advanceVaultReferenceOffMain,
  changeVaultCredentialWriterOffMain,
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
  sealWorkspaceVaultOffMain,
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

  it('seals active Workspace Vault plans, receipts, and run-bound tokens atomically (RG-B5)', async () => {
    const { dataRoot, coreDb, workspaceId, ownerUserId } = await setupVaultFixture();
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

  it('serves Vault and Server MCP operations with zero Main SQLite prepares and zero secret leakage', async () => {
    const { dataRoot, coreDb, workspaceDb, workspaceId, localActor, context, unlockState } =
      await setupVaultFixture();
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
      await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const requestId = allocateEntityId('ar');
    const now = new Date().toISOString();

    await unlockState.backend().store({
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

  it('lists pending grant requests, executes approved vault.grant-issue once via runApprovedCommand, and refuses repeats (B1)', async () => {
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
    await unlockState.backend().store({
      referenceId,
      material: `b1-secret-${randomBytes(8).toString('hex')}`,
      metadata: { ownerScope: 'workspace', workspaceId },
    });
    await createVaultReferenceOffMain(dataRoot, {
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Reviewed grant key',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
    });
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

        // Second issue on the same approval refuses pending_request_used and creates no 2nd grant.
        await expect(
          vaultOps['vault.grant-issue'](
            { workspaceId, threadId, approvalRequestId: requestId },
            context
          )
        ).rejects.toMatchObject({ code: 'pending_request_used', status: 409 });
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
            displayName: 'UUIDv7 Server MCP Key A',
            secretKind: 'api-key',
            material: `mcp-a-${randomBytes(8).toString('hex')}`,
          },
          context
        );
        const refB = await serverMcpOps['vault.server-mcp-secret-create'](
          {
            displayName: 'UUIDv7 Server MCP Key B',
            secretKind: 'api-key',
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
      referenceId,
      ownerScope: 'workspace',
      workspaceId,
      displayName: 'Cross-DB live-view secret',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
      backendLocator: `encrypted-file://workspace/${workspaceId}/vault/${referenceId}`,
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
      now,
    });
    await advanceVaultReferenceOffMain(dataRoot, {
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
      now,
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
            displayName: 'Provider refresh family secret',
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
