import { randomUUID } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { expect, it } from 'vitest';
import { workspaceStorageOperations } from '../storage-operations/workspace.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import {
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  getVaultGrantOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { deriveWorkspaceInvitationId } from '../workspace-provisioning.js';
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
      ...owner,
      actor,
      referenceId,
      displayName: 'Example',
      secretKind: 'api-key',
      backendKind: 'encrypted-file',
    });
    await createVaultGrantOffMain(dataRoot, {
      ...owner,
      grantId,
      vaultReferenceId: referenceId,
      allowedInjectionPaths: ['gateway-only'],
      lifetime: 'workspace',
    });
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
    workspace.exec("UPDATE vault_grants SET status='active', ended_reason='later-reason'");
    expect((await getVaultGrantOffMain(dataRoot, owner, grantId))?.status).toBe('revoked');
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
    expect(membership(member)).not.toEqual(first);
    expect(membership(owner)).toEqual(unchanged);
  } finally {
    await fixture.close();
  }
});
