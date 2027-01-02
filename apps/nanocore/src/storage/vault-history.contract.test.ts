import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { fixtureMaterial } from '../test-support/vault-values.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { prepareVaultAdminAudit } from '../vault/vault-admin-audit-events.js';
import { VaultAuditEventSchema } from '../vault/vault-native-codecs.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  getVaultGrantOffMain,
  rebindWorkspaceVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { deriveWorkspaceInvitationId } from '../workspace/workspace-provisioning.js';
import { workspaceStorageOperations } from '../workspace/workspace-storage-operations.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { withReadOnlySqliteInWorker } from './migrate.js';
import { createStorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

it('preserves who created an item and who first withdrew it and its grant', async () => {
  // A-VLT-2, A-VLT-7
  const actor = { kind: 'user', id: allocateEntityId('usr') } as const;
  const other = { kind: 'user', id: allocateEntityId('usr') } as const;
  const fixture = createStorageFixture([actor.id, other.id]);
  const { dataRoot, workspaceId, workspace } = fixture;
  try {
    const owner = { ownerScope: 'workspace', workspaceId } as const;
    const referenceId = allocateEntityId('vault');
    const grantId = allocateEntityId('grant');
    const now = '2026-12-22T01:00:00.000Z';
    await createVaultReferenceOffMain(dataRoot, {
      sealed: fixtureMaterial(owner, referenceId, 1),
      ...owner,
      actor,
      referenceId,
      displayName: 'Example',
      secretKind: 'api-key',
    });
    await createVaultGrantOffMain(dataRoot, {
      ...owner,
      grantId,
      vaultReferenceId: referenceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
    await expect(revokeVaultReferenceOffMain(dataRoot, { owner, referenceId })).rejects.toThrow();
    await revokeVaultReferenceOffMain(dataRoot, { owner, referenceId, actor: other, now });
    await revokeVaultReferenceOffMain(dataRoot, { owner, referenceId, actor });
    const ending = { ended_at: now, ended_by_json: JSON.stringify(other) };
    expect(workspace.prepare('SELECT * FROM vault_references').get()).toMatchObject({
      ...ending,
      created_by_json: JSON.stringify(actor),
      ended_reason: 'withdrawn',
    });
    expect(workspace.prepare('SELECT * FROM vault_grants').get()).toMatchObject({
      ...ending,
      ended_reason: 'item-withdrawn',
    });
    expect(() => workspace.exec('UPDATE vault_grants SET ended_by_json = NULL')).toThrow();
    expect(() => workspace.exec("UPDATE vault_references SET fields_json = 'broken'")).toThrow();
    workspace.exec("UPDATE vault_grants SET ended_reason='later-reason'");
    expect((await getVaultGrantOffMain(dataRoot, owner, grantId))?.status).toBe('revoked');
    // An older copy can say unbound even when the ending survived.
    workspace.exec("UPDATE vault_references SET status='unbound'");
    const fresh = allocateEntityId('vault');
    await expect(
      rebindWorkspaceVaultReferenceOffMain(dataRoot, {
        actor,
        sourceReferenceId: referenceId,
        referenceId: fresh,
        workspaceId,
        currentVersion: 1,
        sealed: fixtureMaterial(owner, fresh, 1),
      })
    ).rejects.toThrow();
    // A revoked row from before the upgrade has no evidence of who ended it.
    workspace.exec(
      "UPDATE vault_references SET status='revoked', ended_by_json=NULL, ended_at=NULL, ended_reason=NULL"
    );
    await revokeVaultReferenceOffMain(dataRoot, { owner, referenceId, actor });
    expect(workspace.prepare('SELECT ended_at FROM vault_references').pluck().get()).toBeNull();
  } finally {
    await fixture.close();
  }
});

it('gives a returning member a fresh membership without changing the owner membership', async () => {
  // A-POL-26, A-POL-35
  const owner = allocateEntityId('usr'),
    member = allocateEntityId('usr');
  const fixture = await createWorkspaceFixture([owner, member]);
  const { dataRoot, workspaceId } = fixture;
  try {
    const client = getCoreStorageClient(dataRoot);
    const target = await workspaceTarget(dataRoot, workspaceId);
    const caller = (userId: string) =>
      ({ kind: 'user', userId, isDeploymentAdministrator: false }) as const;
    const membership = (id: string) =>
      withReadOnlySqliteInWorker(target.dbPath, (db) =>
        db.prepare('SELECT membership_id FROM workspace_members WHERE user_id=?').pluck().get(id)
      );
    const first = membership(member);
    const unchanged = membership(owner);
    await client.write(target, workspaceStorageOperations.ops.memberRemove, {
      caller: caller(owner),
      remove: {
        mode: 'remove',
        workspaceId,
        memberUserId: member,
        requestId: randomUUID(),
        expectedRevision: 1,
      },
    });
    const requestId = randomUUID();
    const invitationId = deriveWorkspaceInvitationId(workspaceId, owner, requestId);
    const invitation = await client.write(target, workspaceStorageOperations.ops.invitationCreate, {
      caller: caller(owner),
      create: {
        workspaceId,
        invitationId,
        requestId,
        inviteeUserId: member,
        inviteeActive: true,
        codeDigest: null,
        expiresAt: null,
      },
    });
    await client.write(target, workspaceStorageOperations.ops.invitationAccept, {
      caller: caller(member),
      transition: {
        workspaceId,
        invitationId,
        requestId: randomUUID(),
        expectedRevision: invitation.value.revision,
      },
    });
    const returned = membership(member);
    expect(returned).toEqual(expect.any(String));
    expect(returned).not.toEqual(first);
    expect(membership(owner)).toEqual(unchanged);
  } finally {
    await fixture.close();
  }
});

it('reads earlier Vault Audit evidence and writes the same marker without a storage kind', () => {
  const { audit } = prepareVaultAdminAudit({
    action: 'vault.lock',
    outcome: 'succeeded',
    summary: 'Vault locked.',
  });
  expect(VaultAuditEventSchema.parse(audit).kernelEvidence).toEqual({ kind: 'vault.admin' });
  const earlier = {
    ...audit,
    resource: 'vault:encrypted-file',
    kernelEvidence: { kind: 'vault.admin', backendKind: 'encrypted-file' },
  };
  expect(VaultAuditEventSchema.parse(earlier).kernelEvidence).toEqual(earlier.kernelEvidence);
});
