import { randomBytes, randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents, prepareAuditEvent } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { getGate, respondGate } from '../history/gate.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread } from '../history/work-history-writes.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { PolicyInterception } from '../policy/interception.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS } from '../storage/storage-caller.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import {
  createLocalWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import { createServerMcpVaultOperationImplementations } from './server-mcp-vault-operations.js';
import { VaultGrantNarrowingError } from './vault-grants.js';
import { createVaultOperationImplementations } from './vault-operation-implementations.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  createVaultUseRecordOffMain,
  getVaultGrantOffMain,
  getVaultUseRecordOffMain,
  listVaultGrantsOffMain,
  narrowVaultGrantOffMain,
} from './vault-storage.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

const fixtures: WorkspaceFixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) {
    await fixture.close();
  }
});

async function setupVaultFixture(): Promise<{
  dataRoot: string;
  workspaceId: string;
  ownerUserId: string;
  localActor: Actor;
  context: AdmittedOperationContext;
  unlockState: ReturnType<typeof createVaultUnlockState>;
  masterKey: Uint8Array;
}> {
  const fixture = await createLocalWorkspaceFixture();
  fixtures.push(fixture);
  const ownerUserId = fixture.memberIds[0]!;
  const { dataRoot, workspaceId } = fixture;

  const localActor: Actor = { kind: 'local', userId: ownerUserId };
  const context: AdmittedOperationContext = {
    kind: 'public',
    modelRole: null,
    actor: localActor,
    actorRef: { kind: 'user', id: ownerUserId },
    caller: {
      kind: 'user',
      userId: ownerUserId,
      isDeploymentAdministrator: true,
      closed: EMPTY_CLOSED_THREADS,
    },
    scope: { kind: 'workspace', workspaceId },
  };
  const unlockState = createVaultUnlockState({
    dataRoot,
  });
  const masterKey = randomBytes(32);
  await unlockState.unlock({ masterKey });

  return {
    dataRoot,
    workspaceId,
    ownerUserId,
    localActor,
    context,
    unlockState,
    masterKey,
  };
}

describe('Vault Tier 1 storage contracts', () => {
  it('enforces strictly monotonic grant narrowing with atomic audit', async () => {
    const { dataRoot, workspaceId, ownerUserId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const wideGrantId = allocateEntityId('grant');
    const narrowGrantId = allocateEntityId('grant');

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
      displayName: 'MCP key',
      secretKind: 'api-key',
    });
    await createVaultGrantOffMain(dataRoot, {
      grantId: wideGrantId,
      vaultReferenceId: referenceId,
      ownerScope: 'workspace',
      workspaceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    // No-op narrowing refuses with 400 and leaves original grant active.
    await expect(
      narrowVaultGrantOffMain(dataRoot, {
        actor: { kind: 'system', id: 'core', responsibleUserId: null },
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

    // Strictly narrower replacement revokes predecessor and writes linked audit.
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

    const wsAudits = await listWorkspaceAuditEvents(dataRoot, workspaceId, CORE_CALLER);
    expect(
      wsAudits.some((event) => event.id === narrowAudit.id && event.vaultGrantId === narrowGrantId)
    ).toBe(true);

    // Changing capability to a sibling (non-narrowing) refuses with 400.
    await expect(
      narrowVaultGrantOffMain(dataRoot, {
        actor: { kind: 'system', id: 'core', responsibleUserId: null },
        grantId: narrowGrantId,
        replacementGrantId: allocateEntityId('grant'),
        constraints: { targetCapabilityId: 'mcp.call-tool' },
        owner: { ownerScope: 'workspace', workspaceId },
      })
    ).rejects.toMatchObject({ status: 400 });

    // A narrowing whose Audit record cannot be written leaves the grant as it was. This record's
    // identity is already taken, so the second write of it fails.
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const replacementGrantId = allocateEntityId('grant');
    const workspaceOwner = { ownerScope: 'workspace', workspaceId } as const;
    const narrowAgain = (audit: typeof narrowAudit) =>
      narrowVaultGrantOffMain(dataRoot, {
        grantId: narrowGrantId,
        replacementGrantId,
        constraints: { expiresAt },
        owner: { ownerScope: 'workspace', workspaceId },
        audit,
      });
    await expect(narrowAgain(narrowAudit)).rejects.toMatchObject({ code: 'constraint' });
    const kept = await getVaultGrantOffMain(dataRoot, workspaceOwner, narrowGrantId);
    expect(kept?.status).toBe('active');
    expect(await getVaultGrantOffMain(dataRoot, workspaceOwner, replacementGrantId)).toBeNull();
    // The record was the only obstacle: the same replacement is written with a free identity.
    const { grant } = await narrowAgain({ ...narrowAudit, id: allocateEntityId('aud') });
    expect(grant).toMatchObject({ grantId: replacementGrantId, status: 'active', expiresAt });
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

        const destination = 'https://mcp.example.test';
        const first = await serverMcpOps['vault.server-mcp-grant-create'](
          {
            requestId: createRequestId,
            referenceId: refA.referenceId,
            destination,
            expiresAt: expiryA,
          },
          context
        );
        const replay = await serverMcpOps['vault.server-mcp-grant-create'](
          {
            requestId: createRequestId,
            referenceId: refA.referenceId,
            destination,
            expiresAt: expiryA,
          },
          context
        );
        expect(replay.grantId).toBe(first.grantId);
        expect((await serverMcpOps['vault.server-mcp-grant-list']({}, context)).items).toHaveLength(
          1
        );

        // Changing expiry under the same requestId refuses 409 idempotency_key_conflict.
        await expect(
          serverMcpOps['vault.server-mcp-grant-create'](
            {
              requestId: createRequestId,
              referenceId: refA.referenceId,
              destination,
              expiresAt: expiryB,
            },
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
          {
            requestId: createRequestId,
            referenceId: refA.referenceId,
            destination,
            expiresAt: expiryA,
          },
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

  it('refuses a conflicting Vault use under an existing useId without appending its audit (A3)', async () => {
    const { dataRoot, workspaceId, ownerUserId } = await setupVaultFixture();
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const useId = allocateEntityId('vu');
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
      displayName: 'Use conflict key',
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
      runtimeConfigManager: await openRuntimeConfig({ dataRoot, mode: 'local' }),
      coreDb: { dataRoot },
      dataRoot,
      vaultUnlockState: unlockState,
      policyInterception: new PolicyInterception(),
    });

    await withWorkerWorkspaceMembership(
      { dataRoot },
      { mode: 'all', actor: localActor },
      async () => {
        const createdSecret = await vaultOps['vault.secret-create'](
          {
            workspaceId,
            secretKind: 'api-key',
            material: `vault-expiry-check-${randomBytes(8).toString('hex')}`,
          },
          { ...context, publicRequestId: randomUUID() }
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
              destination: 'https://mcp.example.test',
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

        await new Promise((resolve) =>
          setTimeout(resolve, Math.max(0, Date.parse(shortExpiry) + 1 - Date.now()))
        );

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
