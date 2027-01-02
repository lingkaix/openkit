import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { disableCanonicalUserOffMain } from '../auth/identity-storage.js';
import { membershipCopy } from '../auth/membership-copy.js';
import * as turns from '../runtime/execution-turn-storage-ops.js';
import {
  openPersonActionCredentials,
  openToolCredentials,
} from '../runtime/team-tool-credentials.js';
import {
  inspectEarlierSecretsMetadata,
  readEarlierSecrets,
} from '../runtime/worker-check-values.js';
import { openWorkerSecrets, readWorkerSecretSupply } from '../runtime/worker-secrets.js';
import { admitMember, removeMember } from '../test-support/workspace-fixture.js';
import { findCredentialHolders } from '../vault/credential-holders.js';
import { actionMcpCapability } from '../vault/server-mcp-authority.js';
import { claimVaultValue, showVaultValue } from '../vault/vault-claim.js';
import { vaultCopy } from '../vault/vault-copy.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantOffMain,
  createVaultReferenceOffMain,
  createVaultShareOffMain,
  editVaultReferenceOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  listVaultSharesOffMain,
  listVaultUseRecordsOffMain,
  narrowVaultGrantOffMain,
  revokeVaultShareOffMain,
  type VaultSupplyOrigin,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { transferWorkspaceOwnershipOffMain } from '../workspace/workspace-provisioning.js';
import { readCoreWorkspaceRegistryOffMain } from '../workspace/workspace-storage-operations.js';
import { controlStoreFor } from './control-store.js';
import { snapshotSqliteToPortableCopy } from './migrate.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  recordFixtureRestore,
  type StorageFixture,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { type ReplacedWorkspace, restoreWorkspaceRecords } from './workspace-copy.js';

const workerPlace = {
  kind: 'worker',
  hostId: 'host-primary',
  receiptStoreId: 'a'.repeat(64),
  physicalEpoch: 'hepoch_00000000-0000-7000-8000-000000000001',
  sandboxIncarnationId: 'sbx_00000000-0000-7000-8000-000000000001',
} as const;
const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
const userId = actor.id;
/** Owns the Workspace, so that the person under test can leave it and return. */
const workspaceOwnerId = 'usr_00000000-0000-7000-8000-000000000003';
let fixture: StorageFixture;
afterEach(async () => {
  await fixture.close();
});
async function setup(expiresAt?: string) {
  fixture = createStorageFixture([workspaceOwnerId, userId]);
  const { dataRoot, workspaceId } = fixture;
  seedFixtureUsers(fixture);
  initializeFixturePolicy(fixture);
  const vault = createVaultUnlockState({ dataRoot });
  const backend = await vault.unlock({ masterKey: randomBytes(32) });
  const owner = { ownerScope: 'user' as const, userId };
  const workspace = { ownerScope: 'workspace' as const, workspaceId };
  const add = async (
    metadata: typeof owner | typeof workspace | { ownerScope: 'server' },
    login = false,
    material: string = randomUUID()
  ) => {
    const referenceId = allocateEntityId('vault');
    await backend.store(
      { referenceId, material, metadata },
      async (_, sealed) =>
        (
          await createVaultReferenceOffMain(dataRoot, {
            ...metadata,
            actor,
            referenceId,
            secretKind: login ? 'codex-auth-json' : 'api-key',
            ...(login
              ? {
                  login: {
                    provider: 'codex' as const,
                    accountId: randomUUID(),
                    quarantined: false,
                  },
                }
              : {}),
            ...(expiresAt ? { expiresAt } : {}),
            displayName: 'Personal',
            workersMayHold: !login,
            peopleMaySee: !login,
            sealed,
          })
        ).reference
    );
    return referenceId;
  };
  const material = randomUUID();
  const referenceId = await add(owner, false, material);
  const share = () =>
    createVaultShareOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      actor: { kind: 'user', id: userId },
      userId,
      workspaceId,
      referenceId,
      shareId: randomUUID(),
      audience: 'own-work',
      workersMayHold: true,
    });
  const grant = (shareId?: string, referenceOrigin?: VaultSupplyOrigin) =>
    createVaultGrantOffMain(dataRoot, {
      ...workspace,
      grantId: allocateEntityId('grant'),
      vaultReferenceId: referenceId,
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'workspace',
      ...(shareId ? { shareId } : {}),
      ...(referenceOrigin ? { referenceOrigin } : {}),
    });
  const claim = (grantId: string, responsibleUserId = userId) =>
    claimVaultValue({
      dataRoot,
      backend,
      owner,
      consumerWorkspaceId: workspaceId,
      grantOwnerScope: 'workspace',
      referenceId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-file',
      target: '/run/item',
      launchId: 'launch_00000000-0000-7000-8000-000000000001',
      responsibleUserId,
      holderKind: 'worker',
      holderId: 'launch_00000000-0000-7000-8000-000000000001',
      holderPlace: workerPlace,
    });
  return {
    owner,
    workspace,
    referenceId,
    material,
    share,
    grant,
    claim,
    dataRoot,
    workspaceId,
    backend,
    add,
    vault,
  };
}

const memberOfWorkspace = () => ({
  dataRoot: fixture.dataRoot,
  workspaceId: fixture.workspaceId,
  ownerId: workspaceOwnerId,
  memberId: userId,
});
async function transferWorkspace(from: string, to: string) {
  const { dataRoot, workspaceId } = fixture;
  const query = { kind: 'registry' as const, workspaceId };
  const found = await readCoreWorkspaceRegistryOffMain(dataRoot, query);
  if (found.kind !== 'registry' || !found.record)
    throw new Error('The Workspace is not registered.');
  await transferWorkspaceOwnershipOffMain(dataRoot, {
    caller: { kind: 'user', userId: from, isDeploymentAdministrator: false },
    workspaceId,
    targetUserId: to,
    requestId: randomUUID(),
    expectedRegistryRevision: found.record.registryRevision,
  });
}

it('binds a Workspace grant to a single consent and membership across role changes and rejoining', async () => {
  // A-VLT-34
  const { share, grant, claim, dataRoot, workspace } = await setup();
  await expect(grant()).rejects.toThrow();
  const a = await share();
  const { grantId } = await grant(a.shareId);
  await expect(claim(grantId, 'usr_00000000-0000-7000-8000-000000000002')).rejects.toMatchObject({
    refusalCode: 'audience-mismatch',
  });
  await transferWorkspace(workspaceOwnerId, userId);
  await claim(grantId);
  await transferWorkspace(userId, workspaceOwnerId);
  await claim(grantId);
  const replacement = await narrowVaultGrantOffMain(dataRoot, {
    actor,
    owner: workspace,
    grantId,
    replacementGrantId: allocateEntityId('grant'),
    constraints: { expiresAt: new Date(Date.now() + 60000).toISOString() },
  });
  expect(replacement.grant.shareId).toBe(a.shareId);
  const refusedClaim = { refusalCode: 'membership-inactive' };
  const refusedGrant = { code: 'vault_grant_not_active', storageCheck: 'share-inactive' };
  await removeMember(memberOfWorkspace());
  await expect(claim(replacement.grant.grantId)).rejects.toMatchObject(refusedClaim);
  await expect(grant(a.shareId)).rejects.toMatchObject(refusedGrant);
  await admitMember(memberOfWorkspace());
  await expect(claim(replacement.grant.grantId)).rejects.toMatchObject(refusedClaim);
  await expect(grant(a.shareId)).rejects.toMatchObject(refusedGrant);
  const b = await share();
  const current = await grant(b.shareId);
  await claim(current.grantId);
  await disableCanonicalUserOffMain(dataRoot, {
    actor: seedFixtureSession(dataRoot, workspaceOwnerId, 'administrator').actor,
    targetUserId: userId,
    requestId: randomUUID(),
  });
  await expect(claim(current.grantId)).rejects.toMatchObject({ refusalCode: 'owner-disabled' });
  // A caller that already knows the owner of the item meets the same rule in storage.
  await expect(
    grant(b.shareId, { scope: 'user', id: userId, generation: 1 })
  ).rejects.toMatchObject({ ...refusedGrant, storageCheck: 'share-required' });
});

it('requires new consent after restoring a Workspace to a capture where the member was removed', async () => {
  // A-VLT-34, A-POL-35, ENG-RESTORE-POINT-IN-TIME-1227
  const { workspaceId, share, grant, claim } = await setup();
  const a = await share();
  const old = await grant(a.shareId);
  await removeMember(memberOfWorkspace());
  const now = new Date().toISOString();
  const store = controlStoreFor(fixture.workspace);
  restoreWorkspaceRecords(membershipCopy, (change) => store.write(change), {
    workspaceId,
    root: fixture.dataRoot,
    files: new Set(),
    replaced: null,
    liveRoot: fixture.dataRoot,
    channelsBlocked: false,
    targetGeneration: '1', // This fixture restores in place on generation 1.
    ownerUserId: workspaceOwnerId,
    now,
    restoredBy: { userId: workspaceOwnerId, requestId: randomUUID() },
    interruptedTurnIds: [],
  });
  await expect(claim(old.grantId)).rejects.toMatchObject({ refusalCode: 'membership-inactive' });
  await admitMember(memberOfWorkspace());
  await expect(claim(old.grantId)).rejects.toMatchObject({ refusalCode: 'membership-inactive' });
  await expect(grant(a.shareId)).rejects.toThrow();
  const b = await share();
  await claim((await grant(b.shareId)).grantId);
});

it.each(['same', 'different', 'unreadable'] as const)(
  'ends the old grant and requires proof of the same stay to reuse consent on Workspace restore (%s, A-VLT-30/34, A-POL-35)',
  checkRestoredShare
);
async function checkRestoredShare(stay: 'same' | 'different' | 'unreadable') {
  const { workspaceId, dataRoot, workspace, share, grant, claim } = await setup();
  const now = new Date().toISOString();
  const membership = (id: string) =>
    fixture.workspace
      .prepare(
        'SELECT membership_id, status, revision, joined_at FROM workspace_members WHERE workspace_id=? AND user_id=?'
      )
      .get(workspaceId, id) as {
      membership_id: string;
      status: string;
      revision: number;
      joined_at: string;
    };
  const captured = membership(userId);
  const ownerAtCapture = membership(workspaceOwnerId);
  expect(ownerAtCapture).toMatchObject({ status: 'active' });
  expect(captured).toMatchObject({ status: 'active' });
  const consent = await share();
  const old = await grant(consent.shareId);
  await claim(old.grantId);
  const store = controlStoreFor(fixture.workspace);
  const restore = (replaced: ReplacedWorkspace | null) =>
    restoreWorkspaceRecords([...membershipCopy, ...vaultCopy], (change) => store.write(change), {
      workspaceId,
      root: fixture.dataRoot,
      files: new Set(),
      replaced,
      liveRoot: fixture.dataRoot,
      channelsBlocked: false,
      targetGeneration: '1', // This fixture restores in place on generation 1.
      ownerUserId: workspaceOwnerId,
      now,
      restoredBy: { userId: workspaceOwnerId, requestId: randomUUID() },
      interruptedTurnIds: [],
    });
  const laterId = stay === 'different' ? randomUUID() : captured.membership_id;
  if (stay === 'unreadable') {
    restore(null);
  } else {
    const path = join(dataRoot, 'replaced.sqlite');
    snapshotSqliteToPortableCopy(fixture.workspace.name, path);
    const later = new Database(path, { fileMustExist: true });
    try {
      if (stay === 'different') {
        expect(
          later
            .prepare('UPDATE workspace_members SET membership_id=? WHERE user_id=?')
            .run(laterId, userId) // write-time-exception: a later stay, only in the replaced copy
        ).toHaveProperty('changes', 1);
      }
      controlStoreFor(later).read((tx) => restore({ tx, root: dataRoot, isReadable: () => true }));
    } finally {
      later.close();
    }
  }
  const restored = membership(userId);
  expect(restored).toEqual({ ...captured, membership_id: expect.stringMatching(/\S/) });
  if (stay === 'same') expect(restored).toEqual(captured);
  else expect([captured.membership_id, laterId]).not.toContain(restored.membership_id);
  const restoredOwner = membership(workspaceOwnerId);
  if (stay === 'unreadable') {
    expect(restoredOwner).toEqual({
      ...ownerAtCapture,
      membership_id: expect.stringMatching(/\S/),
    });
    expect(restoredOwner.membership_id).not.toBe(ownerAtCapture.membership_id);
  } else expect(restoredOwner).toEqual(ownerAtCapture);
  expect(await getVaultGrantOffMain(dataRoot, workspace, old.grantId)).toMatchObject({
    status: 'revoked',
    endedReason: 'restore',
  });
  await expect(claim(old.grantId)).rejects.toMatchObject({ refusalCode: 'grant-inactive' });
  expect(
    (await listVaultSharesOffMain(dataRoot, userId, workspaceId)).find(
      (row) => row.shareId === consent.shareId
    )?.status
  ).toBe(stay === 'same' ? 'active' : 'ended');
  if (stay !== 'same')
    await expect(grant(consent.shareId)).rejects.toMatchObject({
      code: 'vault_grant_not_active',
      storageCheck: 'share-inactive',
    });
  const currentConsent = stay === 'same' ? consent : await share();
  const current = await grant(currentConsent.shareId);
  await claim(current.grantId);
  await removeMember(memberOfWorkspace());
  await admitMember(memberOfWorkspace());
  await expect(claim(current.grantId)).rejects.toMatchObject({
    refusalCode: 'membership-inactive',
  });
  await expect(grant(currentConsent.shareId)).rejects.toMatchObject({
    code: 'vault_grant_not_active',
    storageCheck: 'share-inactive',
  });
  const fresh = await share();
  await claim((await grant(fresh.shareId)).grantId);
}

it('orders a User share ending against Worker claims and preserves the evidence of each accepted claim', async () => {
  // A-VLT-9, A-VLT-34
  const { share, grant, claim, dataRoot, owner, referenceId } = await setup();
  const { shareId } = await share();
  const { grantId } = await grant(shareId);
  await claim(grantId);
  const [first, ended, last] = await Promise.allSettled([
    claim(grantId),
    revokeVaultShareOffMain(dataRoot, { userId, actor, shareId }),
    claim(grantId),
  ]);
  if (ended.status === 'rejected') throw ended.reason;
  const uses = (
    await listVaultUseRecordsOffMain(dataRoot, owner, { vaultReferenceId: referenceId })
  ).filter((use) => use.outcome === 'succeeded');
  expect(uses.length).toBe(
    1 + [first, last].filter((answer) => answer.status === 'fulfilled').length
  );
  for (const use of uses) {
    expect(use.shareId).toBe(shareId);
    expect(Date.parse(use.usedAt)).toBeLessThanOrEqual(Date.parse(ended.value.endedAt!));
  }
  await expect(claim(grantId)).rejects.toMatchObject({ refusalCode: 'share-inactive' });
});

it('can take back a share with no readable Workspace membership table', async () => {
  // A-VLT-34
  const { share, dataRoot } = await setup();
  const { shareId } = await share();
  fixture.workspace.exec('ALTER TABLE workspace_members RENAME TO unavailable_members');
  const ended = await revokeVaultShareOffMain(dataRoot, { userId, actor, shareId });
  expect(ended.endedAt).toBeTruthy();
  expect((await listVaultSharesOffMain(dataRoot, userId))[0]?.endedAt).toBe(ended.endedAt);
});

it('never shows Server items and checks the newest restore of each applicable scope', async () => {
  // A-VLT-3, A-VLT-30
  const { add, backend, dataRoot, workspace, workspaceId, owner, referenceId } = await setup();
  const server = { ownerScope: 'server' } as const;
  const show = (target: typeof server | typeof workspace | typeof owner, id: string) =>
    showVaultValue({
      dataRoot,
      backend,
      owner: target,
      referenceId: id,
      actor,
      responsibleUserId: userId,
      resolvingPath: 'person',
      recheck: async () => {},
    });
  await expect(show(server, await add(server))).rejects.toMatchObject({
    refusalCode: 'people-may-not-see',
  });
  const local = await add(workspace);
  // An earlier confirmed restore of each scope must not stand for the newest one.
  const earlier = '2026-01-01T00:00:00.000Z';
  const time = new Date().toISOString();
  for (const scope of [{ workspaceId }, {}])
    recordFixtureRestore(fixture, { ...scope, restoreId: randomUUID(), restoredAt: earlier })(
      actor,
      earlier
    );
  const confirm = recordFixtureRestore(fixture, {
    workspaceId,
    restoreId: randomUUID(),
    restoredAt: time,
  });
  await expect(show(workspace, local)).rejects.toMatchObject({
    refusalCode: 'restore-confirmation-required',
  });
  await show(owner, referenceId);
  confirm(actor, time);
  await show(workspace, local);
  recordFixtureRestore(fixture, { restoreId: randomUUID(), restoredAt: time });
  await expect(show(owner, referenceId)).rejects.toMatchObject({
    refusalCode: 'restore-confirmation-required',
  });
  await expect(show(workspace, local)).rejects.toMatchObject({
    refusalCode: 'restore-confirmation-required',
  });
});

it('ends the personal grant and consent with the replacement of an expired item', async () => {
  // A-VLT-32, A-VLT-34
  const clock = Date.now();
  const { owner, dataRoot, referenceId, share, grant, claim, backend } = await setup(
    new Date(clock + 60000).toISOString()
  );
  const a = await share();
  const { grantId } = await grant(a.shareId);
  const local = await createVaultGrantOffMain(dataRoot, {
    ...owner,
    grantId: allocateEntityId('grant'),
    vaultReferenceId: referenceId,
    lifetime: 'user',
    allowedInjectionPaths: ['runtime-file'],
  });
  const reference = await getVaultReferenceOffMain(dataRoot, owner, referenceId);
  const replacedAt = new Date(clock + 61000).toISOString();
  await backend.rotate({ reference: reference!, material: randomUUID() }, async (version, sealed) =>
    advanceVaultReferenceOffMain(dataRoot, {
      actor,
      owner,
      referenceId,
      currentVersion: version,
      expectedWriterGeneration: 0,
      sealed,
      expiresAt: null,
      now: () => replacedAt,
    })
  );
  expect((await getVaultGrantOffMain(dataRoot, owner, local.grantId))?.endedAt).toBe(replacedAt);
  expect((await listVaultSharesOffMain(dataRoot, userId))[0]?.endedAt).toBe(replacedAt);
  await expect(claim(grantId)).rejects.toMatchObject({ refusalCode: 'share-inactive' });
});

it('distinguishes Core use from showing a value to a person without adding a holder', async () => {
  // A-VLT-3, A-VLT-13
  const { owner, referenceId, dataRoot, backend } = await setup();
  const input = { owner, referenceId, dataRoot, backend, actor, responsibleUserId: userId };
  const internal = await claimVaultValue({ ...input, resolvingPath: 'admin' });
  internal.value.fill(0);
  const inspect = () => findCredentialHolders(dataRoot, { owner, referenceId });
  const before = await inspect();
  expect(before.gatewayExposure).toBe(false);
  expect(before.withValue).not.toHaveProperty('shownToPerson');
  const show = { ...input, resolvingPath: 'person' as const, recheck: async () => {} };
  await showVaultValue(show);
  const after = await inspect();
  expect(after.gatewayExposure).toBe(false);
  expect(after.withValue).toMatchObject({ shownToPerson: true, turns: [], hiddenCount: 0 });
});

it('refuses a holder on a use for a person', async () => {
  // A-VLT-3
  const { owner, referenceId, dataRoot, backend } = await setup();
  await expect(
    showVaultValue({
      owner,
      referenceId,
      dataRoot,
      backend,
      actor,
      responsibleUserId: userId,
      resolvingPath: 'person',
      recheck: async () => {},
      holderKind: 'program',
      holderId: 'session',
    }).then(() => true)
  ).rejects.toMatchObject({ refusalCode: 'people-may-not-see' });
  expect(
    (await findCredentialHolders(dataRoot, { owner, referenceId })).withValue
  ).not.toHaveProperty('shownToPerson');
});

it.each(['workspace', 'user'] as const)(
  'delivers a %s item through the Workspace Worker package and records delivery with the item',
  async (scope) => {
    // A-VLT-9, A-VLT-13, A-VLT-34
    const { owner, workspace, dataRoot, workspaceId, share, referenceId, material, add, vault } =
      await setup();
    initializeFixturePolicy(fixture);
    const personal = scope === 'user';
    const value = personal ? material : randomUUID();
    const item = personal ? referenceId : await add(workspace, false, value);
    const issue = (shareId?: string) =>
      createVaultGrantOffMain(dataRoot, {
        ...workspace,
        grantId: allocateEntityId('grant'),
        vaultReferenceId: item,
        lifetime: 'workspace',
        allowedInjectionPaths: ['runtime-env'],
        ...(shareId ? { shareId } : {}),
      });
    const agentId = 'reporter';
    const launchId = allocateEntityId('launch');
    const packageSnapshotId = 'aep_share';
    const threadId = allocateEntityId('th');
    const supply = (vaultGrantId: string, responsibleUserId = userId) =>
      readWorkerSecretSupply(
        dataRoot,
        { workspaceId, launchId, packageSnapshotId, responsibleUserId },
        {
          id: agentId,
          sandbox: {
            credentialDeclarations: [
              { id: 'report', vaultGrantId, visibility: 'runtime-env', targetEnvVarName: 'REPORT' },
            ],
          },
        } as Parameters<typeof readWorkerSecretSupply>[2],
        true
      );
    const a = personal ? await share() : undefined;
    const earlier = a && (await issue(a.shareId));
    if (a) await revokeVaultShareOffMain(dataRoot, { userId, actor, shareId: a.shareId });
    const b = personal ? await share() : undefined;
    const { grantId } = await issue(b?.shareId);
    const open = async (id: string) => {
      const prepared = await supply(id);
      return openWorkerSecrets(
        {
          dataRoot,
          vault,
          runtimeConfig: {
            current: () => ({
              openKitConfig: { schemaVersion: 1 },
              workspaceConfigs: [],
              agentManifests: [{ id: agentId }],
            }),
          } as never,
        },
        {
          snapshotId: packageSnapshotId,
          scope: {
            workspaceId,
            threadId,
            turnId: allocateEntityId('tu'),
            launchId,
            triggerActor: actor,
          },
          agent: { agentId },
          runtime: { session: { reuse: 'never' } },
          credentials: prepared.credentials,
        } as never,
        { workspaceId, triggerActor: actor, serverAdminTokenId: null, credentialRef: null },
        'att_share',
        prepared.files,
        workerPlace
      );
    };
    if (earlier) await expect(open(earlier.grantId).then(() => true)).rejects.toThrow();
    if (personal) await expect(supply(grantId, allocateEntityId('usr'))).rejects.toThrow();
    const delivery = await open(grantId);
    expect(delivery.environment.REPORT === value).toBe(true);
    await delivery.delivered();
    const uses = await listVaultUseRecordsOffMain(dataRoot, personal ? owner : workspace, {
      grantId,
      outcome: 'succeeded',
    });
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      grantId,
      shareId: b?.shareId ?? null,
      consumerWorkspaceId: personal ? workspaceId : null,
      holderKind: 'worker',
      launchId,
      deliveredAt: expect.any(String),
    });
    const check = () =>
      inspectEarlierSecretsMetadata({ dataRoot, vault }, workspaceId, [
        { launchId, packageSnapshotId },
      ]);
    expect(await check()).toMatchObject({ status: 'ok', plans: [{ grantId, referenceId: item }] });
    if (b) {
      await revokeVaultShareOffMain(dataRoot, { userId, actor, shareId: b.shareId });
      await expect(open(grantId).then(() => true)).rejects.toThrow();
      expect((await check()).status).toBe('gone');
    }
  }
);

it.each(['worker', 'person'] as const)(
  'uses a default share through the %s gateway without giving the Worker a copy',
  async (caller) => {
    // A-VLT-9, A-VLT-33, A-VLT-34
    const { owner, workspace, workspaceId, referenceId, material, dataRoot, vault } = await setup();
    const { shareId } = await createVaultShareOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      actor: { kind: 'user', id: userId },
      userId,
      workspaceId,
      referenceId,
      shareId: randomUUID(),
      audience: 'own-work',
      workersMayHold: false,
    });
    const scope = { kind: 'workspace' as const, workspaceId };
    const endpoint = 'https://tool.example.test/mcp';
    const slot = 'publishing';
    const serverId = 'reporting';
    const { grantId } = await createVaultGrantOffMain(dataRoot, {
      ...workspace,
      grantId: allocateEntityId('grant'),
      vaultReferenceId: referenceId,
      lifetime: 'workspace',
      shareId,
      allowedInjectionPaths: ['gateway-only'],
      destination: 'https://tool.example.test',
      ...(caller === 'person'
        ? { targetCapabilityId: actionMcpCapability({ scope, endpoint, slot, serverId }) }
        : {}),
    });
    const credentialBindings = [
      {
        slot,
        vaultGrantId: grantId,
        sink: { kind: 'header' as const, name: 'X-Report' },
        presentation: 'raw' as const,
      },
    ];
    const launchId = allocateEntityId('launch');
    const callId = allocateEntityId('cap');
    const use = (callerId = userId) =>
      caller === 'person'
        ? openPersonActionCredentials(dataRoot, vault, {
            scope,
            workspaceId,
            endpoint,
            serverId,
            credentialBindings,
            callId,
            operation: 'action.read',
            actor: { kind: 'user', id: callerId },
          })
        : openToolCredentials(dataRoot, vault, {
            server: {
              scope: 'workspace',
              transport: { kind: 'http', endpoint },
              credentialBindings,
            } as never,
            environment: {
              scope: { workspaceId, launchId },
              agent: { agentId: 'reporter' },
            } as never,
            operation: 'mcp.call-tool',
            callId,
            actor: { kind: 'user', id: callerId },
          });
    await expect(use(allocateEntityId('usr')).then(() => true)).rejects.toThrow();
    const opened = await use();
    expect(opened.material?.headers?.['X-Report'] === material).toBe(true);
    await opened.check();
    await opened.delivered();
    const uses = await listVaultUseRecordsOffMain(dataRoot, owner, {
      grantId,
      outcome: 'succeeded',
    });
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatchObject({
      shareId,
      consumerWorkspaceId: workspaceId,
      capabilityCallId: callId,
      holderKind: null,
      injectionPath: 'gateway-only',
      deliveredAt: expect.any(String),
    });
    await revokeVaultShareOffMain(dataRoot, { userId, actor, shareId });
    await expect(opened.check()).rejects.toThrow();
    await expect(use().then(() => true)).rejects.toThrow();
  }
);

it.each(['Login', 'helper'] as const)(
  'checks uncollected Worker files after the share for a %s ends',
  async (kind) => {
    // A-VLT-13, A-VLT-34. Both paths use runtime-token. Only the helper puts a secret in the Sandbox.
    const { dataRoot, workspaceId, workspace, owner, add, backend, vault } = await setup();
    const login = kind === 'Login';
    const referenceId = await add(owner, login);
    const { shareId } = await createVaultShareOffMain(dataRoot, {
      requestId: randomUUID(),
      caller: { kind: 'user', userId, isDeploymentAdministrator: false },
      actor: { kind: 'user', id: userId },
      userId,
      workspaceId,
      referenceId,
      shareId: randomUUID(),
      audience: 'own-work',
      workersMayHold: !login,
    });
    const { grantId } = await createVaultGrantOffMain(dataRoot, {
      ...workspace,
      grantId: allocateEntityId('grant'),
      vaultReferenceId: referenceId,
      lifetime: 'workspace',
      shareId,
      allowedInjectionPaths: ['runtime-token'],
    });
    const launchId = allocateEntityId('launch');
    const claimed = await claimVaultValue({
      dataRoot,
      backend,
      owner,
      consumerWorkspaceId: workspaceId,
      grantOwnerScope: 'workspace',
      referenceId,
      resolvingPath: 'grant',
      grantId,
      injectionPath: 'runtime-token',
      ...(login ? {} : { helperProtocol: 'kubernetes' as const }),
      launchId,
      responsibleUserId: userId,
      holderKind: 'worker',
      holderId: launchId,
      holderPlace: workerPlace,
    });
    claimed.value.fill(0);
    const inspect = () =>
      inspectEarlierSecretsMetadata({ dataRoot, vault }, workspaceId, [
        { launchId, packageSnapshotId: 'aep_share' },
      ]);
    expect(await inspect()).toMatchObject({
      status: 'ok',
      plans: login ? [] : [{ grantId, referenceId }],
    });
    await revokeVaultShareOffMain(dataRoot, { userId, actor, shareId });
    expect(await inspect()).toEqual(
      login
        ? { status: 'ok', plans: [] }
        : { status: 'gone', gone: { grantId, referenceId, canReturn: false } }
    );
  }
);

it('checks the delivery destination independently of permission to show an item to its owner', async () => {
  // A-VLT-3, A-VLT-33
  const { owner, referenceId, dataRoot, backend } = await setup();
  const input = { owner, referenceId, dataRoot, backend, actor, responsibleUserId: userId };
  const destination = 'https://reports.example.test';
  await editVaultReferenceOffMain(dataRoot, {
    owner,
    actor,
    referenceId,
    destinations: [destination],
  });
  await showVaultValue({ ...input, resolvingPath: 'person', recheck: async () => {} });
  await expect(
    claimVaultValue({ ...input, resolvingPath: 'admin' }).then(() => true)
  ).rejects.toMatchObject({ refusalCode: 'destination-unsupported-path' });
});

it('checks the files of an earlier Worker after delivery at an approved Git host', async () => {
  // A-VLT-30, A-VLT-33
  const { dataRoot, workspaceId, workspace, backend, vault, add } = await setup();
  const sample = randomUUID();
  const referenceId = await add(workspace, false, JSON.stringify({ password: sample }));
  const helperHost = 'reports.example.test';
  await editVaultReferenceOffMain(dataRoot, {
    owner: workspace,
    actor,
    referenceId,
    destinations: [`https://${helperHost}`],
  });
  const { grantId } = await createVaultGrantOffMain(dataRoot, {
    ...workspace,
    grantId: allocateEntityId('grant'),
    vaultReferenceId: referenceId,
    lifetime: 'workspace',
    allowedInjectionPaths: ['runtime-token'],
  });
  const launchId = allocateEntityId('launch');
  const claimed = await claimVaultValue({
    dataRoot,
    backend,
    owner: workspace,
    referenceId,
    resolvingPath: 'grant',
    grantId,
    injectionPath: 'runtime-token',
    helperProtocol: 'git',
    helperHost,
    launchId,
    responsibleUserId: userId,
    holderKind: 'worker',
    holderId: launchId,
    holderPlace: workerPlace,
  });
  claimed.value.fill(0);

  // Only the list of uncollected Workers comes from the fixture.
  const state = vi.spyOn(turns, 'readSandboxCaptureStateOffMain').mockResolvedValueOnce({
    uncollected: [{ launchId, packageSnapshotId: 'aep_git' }],
    acceptedGeneration: 0,
    cursor: null,
    workspaceLifecycleState: 'active',
    capture: null,
  });
  try {
    const checks = await readEarlierSecrets(
      { dataRoot, vault },
      {
        workspaceId,
        storageRef: 'reports',
        workSlot: 'main',
      },
      'Task'
    );
    const file = Buffer.from(`report\n${sample}\n`);
    expect(checks.some((value) => value === sample && file.includes(value))).toBe(true);
  } finally {
    state.mockRestore();
  }
});
