// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import {
  applyStandingConfig,
  type Caller,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { claimVaultValue, recordVaultUseDeliveredOffMain } from '../vault/vault-claim.js';
import {
  createVaultReferenceOffMain,
  getVaultGrantOffMain,
  inspectSession,
  invalidateSession,
  readVaultItem,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { restoreDataRootBackup } from '../workspace/data-root-restore.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, userDbPath, workspaceDbPath } from './fs-layout.js';

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
let operator: Caller;
let backupRoot: string;
let laterBackupRoot: string;
let versionOneRoot: string;
let backupId: string;
let referenceId: string;
let withdrawn: string;
let grantId: string;
let shareId: string;
let serverId: string;
const rotation = { expectedVersion: 1, material: randomUUID() };
const rotationId = randomUUID();
const place = {
  kind: 'worker',
  hostId: 'one',
  receiptStoreId: 'store',
  physicalEpoch: 'earlier',
  sandboxIncarnationId: 'worker',
};
const useId = allocateEntityId('vu');

beforeAll(async () => {
  team = await seedTeam();
  const { dataRoot, workspaceId, administrator, member } = team;
  provider = await startModelProvider();
  const vaultKeyFilePath = await placeVaultKey(dataRoot);
  let core = await startCore({ dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, administrator.session, provider);
  await core.stop();
  const providerReferenceId = allocateEntityId('vault');
  const secretRef = `vault://${providerReferenceId}`;
  const apiKey = randomUUID();
  const masterKey = await readFile(vaultKeyFilePath);
  const vault = createVaultUnlockState({ dataRoot });
  try {
    await vault.unlock({ masterKey });
    await vault.backend().store(
      {
        referenceId: providerReferenceId,
        metadata: { ownerScope: 'server' },
        material: Buffer.from(apiKey, 'utf8'),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          referenceId: providerReferenceId,
          actor: { kind: 'user', id: administrator.userId },
          ownerScope: 'server',
          displayName: 'Provider API key',
          secretKind: 'provider-api-key',
          sealed,
        });
        return created.reference;
      }
    );
  } finally {
    vault.lock();
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  const providerKey = {
    scopeKind: 'server' as const,
    ownerId: 'server',
    kind: 'provider',
    instanceId: 'provider_stand_in',
  };
  const published = await readStandingConfig(core, administrator.session, providerKey);
  await applyStandingConfig(
    core,
    administrator.session,
    providerKey,
    {
      ...published.document,
      credentialSource: { kind: 'vault-key', secretRef },
    },
    published,
    'Bind the stand-in provider to a Vault API key.'
  );
  ok(
    await core.call(
      'vault.provider-api-key-set',
      {
        providerId: 'provider_stand_in',
        expectedSecretRef: secretRef,
        apiKey,
      },
      administrator.session
    )
  );
  operator = await openOperator(core, administrator);
  const item = () => ({ secretKind: 'api-key', material: randomUUID(), peopleMaySee: true });
  const create = async () =>
    ok(
      await core.call(
        'vault.secret-create',
        {
          workspaceId,
          secretKind: 'api-key',
          fields: [{ id: 'name', type: 'text', value: randomUUID() }],
          peopleMaySee: true,
        },
        administrator.session
      )
    ).referenceId;
  referenceId = await create();
  withdrawn = await create();
  grantId = ok(
    await core.call(
      'vault.grant-create',
      { workspaceId, referenceId, destination: 'https://tool.example.test' },
      administrator.session
    )
  ).grantId;
  const personal = ok(await core.call('vault.user-secret-create', item(), member.session));
  shareId = ok(
    await core.call(
      'vault.share-create',
      { workspaceId, referenceId: personal.referenceId, audience: 'own-work' },
      member.session
    )
  ).shareId;
  serverId = ok(
    await core.call('vault.server-mcp-secret-create', { material: randomUUID() }, operator)
  ).referenceId;
  backupId = ok(await core.call('backup.create', {}, administrator.session)).backupId;
  backupRoot = join(`${dataRoot}.backups`, backupId);
  await core.stop();
  versionOneRoot = await copyRoot(dataRoot);
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  ok(
    await core.call(
      'vault.server-mcp-secret-rotate',
      { referenceId: serverId, ...rotation },
      operator,
      rotationId
    )
  );
  ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: withdrawn },
      administrator.session
    )
  );
  const later = ok(await core.call('backup.create', {}, administrator.session));
  laterBackupRoot = join(`${dataRoot}.backups`, later.backupId);
  await core.stop();

  const db = new Database(workspaceDbPath(dataRoot, workspaceId), { fileMustExist: true });
  try {
    const at = new Date().toISOString();
    db.prepare(`INSERT INTO vault_use_records (use_id,owner_scope,workspace_id,vault_reference_id,grant_id,resolving_path,outcome,used_at,holder_kind,holder_id,holder_place_json,stop_requested_at)
      VALUES (?,'workspace',?,?,?,'grant','succeeded',?,'worker',?,?,?)`).run(
      useId,
      workspaceId,
      referenceId,
      grantId,
      at,
      randomUUID(),
      JSON.stringify(place),
      at
    );
  } finally {
    db.close();
  }
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('preserves withdrawal, rotation and holder evidence but ends grants and shares before review (A-VLT-30, A-VLT-34, A-FLT-98)', async () => {
  const { workspaceId, member } = team;
  const dataRoot = await copyRoot(team.dataRoot);
  await restoreDataRootBackup({ dataRoot, backupRoot });
  const db = new Database(workspaceDbPath(dataRoot, workspaceId), { readonly: true });
  const user = new Database(userDbPath(dataRoot, member.userId), { readonly: true });
  const control = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    expect(
      db.prepare('SELECT status FROM vault_references WHERE reference_id=?').get(withdrawn)
    ).toEqual({ status: 'revoked' });
    expect(
      db.prepare('SELECT 1 FROM vault_material WHERE reference_id=?').get(withdrawn)
    ).toBeUndefined();
    expect(
      db.prepare('SELECT status,ended_reason FROM vault_grants WHERE grant_id=?').get(grantId)
    ).toEqual({ status: 'revoked', ended_reason: 'restore' });
    expect(
      user.prepare('SELECT ended_reason FROM vault_shares WHERE share_id=?').get(shareId)
    ).toEqual({ ended_reason: 'restore' });
    expect(
      db
        .prepare('SELECT stop_requested_at,holder_ended_at FROM vault_use_records WHERE use_id=?')
        .get(useId)
    ).toEqual({ stop_requested_at: expect.any(String), holder_ended_at: null });
    expect(
      control
        .prepare('SELECT 1 FROM vault_unreturnable_epochs WHERE host_id=? AND physical_epoch=?')
        .get(place.hostId, place.physicalEpoch)
    ).toBeDefined();
    expect(
      control
        .prepare('SELECT current_version FROM vault_references WHERE reference_id=?')
        .get(serverId)
    ).toEqual({ current_version: 2 });
    expect(
      control
        .prepare('SELECT response_id FROM idempotency_requests WHERE request_id=?')
        .get(rotationId)
    ).toEqual({ response_id: serverId });
  } finally {
    control.close();
    db.close();
    user.close();
  }
  const core = await startCore({ dataRoot, mode: 'server' });
  const person = await openSession(core, 'member');
  const admin = await openSession(core, 'administrator');
  const reveal = () =>
    core.call('vault.secret-reveal', { workspaceId, referenceId, confirmed: true }, person.session);
  expect((await reveal()).body.code).toBe('restore_confirmation_required');
  expect((await core.call('vault.restore-status', {}, person.session)).status).toBe(403);
  const review = ok(await core.call('vault.restore-status', {}, admin.session));
  expect(review.places).toContainEqual(
    expect.objectContaining({
      place: expect.objectContaining({ physicalEpoch: place.physicalEpoch }),
      holders: 1,
    })
  );
  ok(
    await core.call('vault.restore-confirm', { restoreId: review.restore.restoreId }, admin.session)
  );
  expect((await reveal()).status).toBe(200);
  const after = ok(await core.call('vault.restore-status', {}, admin.session));
  expect(after.places).toEqual(review.places);
  const declaration = { restoreId: review.restore.restoreId, placeId: review.places[0].placeId };
  expect((await core.call('vault.restore-declare-place', declaration, operator)).status).toBe(403);
  const declare = async () =>
    ok(await core.call('vault.restore-declare-place', declaration, admin.session));
  expect(await declare()).toEqual(declaration);
  expect(await declare()).toEqual(declaration);
  expect(ok(await core.call('vault.restore-status', {}, admin.session)).places).toEqual([]);
  const replay = ok(
    await core.call(
      'vault.server-mcp-secret-rotate',
      { referenceId: serverId, ...rotation },
      operator,
      rotationId
    )
  );
  expect(replay.currentVersion).toBe(2);
  await core.stop();
});

it.each(['the same backup twice', 'a later backup after loss of the original host'])(
  'keeps withdrawals and the original Server rotation receipt when restoring %s (A-VLT-30)',
  async (scenario) => {
    const lost = scenario === 'a later backup after loss of the original host';
    const dataRoot = lost ? join(await fixtureRoot(), 'recovered') : await copyRoot(team.dataRoot);
    await restoreDataRootBackup({ dataRoot, backupRoot, ...(lost ? { replaces: 'none' } : {}) });
    await restoreDataRootBackup({ dataRoot, backupRoot: lost ? laterBackupRoot : backupRoot });
    const control = new Database(coreDbPath(dataRoot), { readonly: true });
    const db = new Database(workspaceDbPath(dataRoot, team.workspaceId), { readonly: true });
    try {
      expect(
        control.prepare("SELECT count(*) FROM vault_restores WHERE kind='whole'").pluck().get()
      ).toBe(2);
      expect(
        control
          .prepare(`SELECT v.current_version,i.request_id FROM vault_references v
        JOIN vault_server_rotations r ON r.reference_id=v.reference_id AND r.material_version=v.current_version
        JOIN idempotency_requests i ON i.request_key=r.request_key AND i.input_hash=r.input_hash
        WHERE v.reference_id=? AND i.response_id=v.reference_id`)
          .get(serverId)
      ).toEqual({ current_version: 2, request_id: rotationId });
      expect(
        db.prepare('SELECT status FROM vault_references WHERE reference_id=?').get(withdrawn)
      ).toEqual({ status: 'revoked' });
      expect(db.prepare('SELECT status FROM vault_grants WHERE grant_id=?').get(grantId)).toEqual({
        status: 'revoked',
      });
    } finally {
      db.close();
      control.close();
    }
  }
);

it('refuses conflicting Server rotations at the same version before replacing the root (A-VLT-30)', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const fork = await startCore({ dataRoot: versionOneRoot, mode: 'server', identified: true });
  const otherRequestId = randomUUID();
  let otherBackupId: string;
  try {
    const rotated = ok(
      await fork.call(
        'vault.server-mcp-secret-rotate',
        { referenceId: serverId, expectedVersion: 1, material: randomUUID() },
        operator,
        otherRequestId
      )
    );
    expect(rotated.currentVersion).toBe(2);
    otherBackupId = ok(await fork.call('backup.create', {}, team.administrator.session)).backupId;
  } finally {
    await fork.stop();
  }

  // Both roots have a real v2 for the same reference, but different requests produced it.
  const rotationRequest = (db: Database.Database) =>
    db
      .prepare(`SELECT i.request_id FROM vault_server_rotations r
        JOIN idempotency_requests i ON i.request_key=r.request_key AND i.input_hash=r.input_hash
        WHERE r.reference_id=? AND r.material_version=2 AND i.response_id=r.reference_id`)
      .pluck()
      .get(serverId);
  for (const [root, requestId] of [
    [dataRoot, rotationId],
    [versionOneRoot, otherRequestId],
  ] as const) {
    const before = new Database(coreDbPath(root), { readonly: true });
    try {
      expect(rotationRequest(before)).toBe(requestId);
    } finally {
      before.close();
    }
  }
  await expect(
    restoreDataRootBackup({
      dataRoot,
      backupRoot: join(`${versionOneRoot}.backups`, otherBackupId),
    })
  ).rejects.toMatchObject({
    status: 409,
    code: 'recovery_required',
    diagnostic: { owner: 'Vault', stage: 'replay', check: 'server-rotation-history' },
  });
  const current = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    expect(
      current.prepare("SELECT 1 FROM vault_restores WHERE kind='whole'").get()
    ).toBeUndefined();
    expect(
      current
        .prepare('SELECT current_version FROM vault_references WHERE reference_id=?')
        .get(serverId)
    ).toEqual({ current_version: 2 });
    expect(rotationRequest(current)).toBe(rotationId);
  } finally {
    current.close();
  }
});

it('requires one administrator confirmation of this restore before using an environment provider key across restarts (A-FLT-71, A-VLT-30)', async () => {
  const base = await fixtureRoot();
  const dataRoot = join(base, 'restored');
  const result = await restoreDataRootBackup({ dataRoot, backupRoot, replaces: 'none' });
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const output = join(base, 'recovery');
  const owner = team.administrator.userId;
  await runOpenKitOperatorCli(
    [
      'admin',
      'recover-access',
      '--data-root',
      dataRoot,
      '--owner-user-id',
      owner,
      '--expires-at',
      expiresAt,
      '--output',
      output,
      '--confirm',
      `issue-server-admin-token:${owner}:${expiresAt}`,
    ],
    { write() {} }
  );
  const caller = { authorization: `Bearer ${JSON.parse(await readFile(output, 'utf8')).token}` };
  const start = () =>
    startCore({
      dataRoot,
      mode: 'server',
      identified: true,
    });
  let live = await start();
  const ask = () =>
    live.send(
      '/v1/responses',
      {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'core', input: 'Check the restored model.' }),
      },
      caller
    );
  const status = async () => ok(await live.call('vault.restore-status', {}, caller)).restore;
  const restore = await status();
  expect(restore.confirmedAt).toBeNull();
  expect(restore.backupStartedAt).toBe(result.manifest.backupStartedAt);
  expect(restore.unreadableOwners).toContainEqual(expect.objectContaining({ owner: 'core' }));
  expect((await ask()).ok).toBe(false);
  expect(provider.requests).toHaveLength(0);
  expect(
    (await live.call('vault.restore-confirm', { restoreId: randomUUID() }, caller)).status
  ).toBe(409);
  await live.stop();
  live = await start();
  expect((await status()).confirmedAt).toBeNull();
  const confirm = async () =>
    ok(await live.call('vault.restore-confirm', { restoreId: restore.restoreId }, caller));
  const answer = await confirm();
  expect(await confirm()).toEqual(answer);
  expect((await status()).confirmedAt).toBe(answer.confirmedAt);
  const response = await ask();
  expect(response.status).toBe(200);
  await response.arrayBuffer();
  expect(provider.requests.length).toBeGreaterThan(0);
  await live.stop();
});

it('keeps the first proved session end across whole restore and refuses a contradictory same-version identity', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const operator = await openOperator(core, team.administrator);
  const referenceId = ok(
    await core.call(
      'vault.server-mcp-secret-create',
      { material: randomUUID(), destinations: ['https://session.example.test'] },
      operator
    )
  ).referenceId;
  const grantId = ok(
    await core.call(
      'vault.server-mcp-grant-create',
      { referenceId, destination: 'https://session.example.test' },
      operator
    )
  ).grantId;
  // Restore the older copy of exactly this version, taken before rejection.
  const id = ok(await core.call('backup.create', {}, team.administrator.session)).backupId;
  const backup = join(`${dataRoot}.backups`, id);
  await core.stop();
  const owner = { ownerScope: 'server' } as const;
  const vault = createVaultUnlockState({ dataRoot });
  const keyPath = join(dirname(team.dataRoot), 'vault-key');
  await vault.unlock({ keyFilePath: keyPath });
  const capabilityCallId = allocateEntityId('cap');
  const claimed = await claimVaultValue({
    dataRoot,
    backend: vault.backend(),
    owner,
    referenceId,
    resolvingPath: 'grant',
    grantId,
    injectionPath: 'gateway-only',
    destination: 'https://session.example.test',
    capabilityCallId,
  });
  await recordVaultUseDeliveredOffMain(
    dataRoot,
    { ownerScope: 'server' },
    { useIds: [claimed.use.useId] }
  );
  expect(
    await invalidateSession(dataRoot, {
      owner,
      referenceId,
      materialVersion: claimed.use.materialVersion!,
      grantId,
      capabilityCallId,
      useId: claimed.use.useId,
    })
  ).toBe('ended');
  const grant = await getVaultGrantOffMain(dataRoot, owner, grantId);
  expect((await inspectSession(dataRoot, grant!))?.status).toBe('login-required');
  const before = await readVaultItem(dataRoot, owner, referenceId);
  expect(before?.session?.invalidatedAt).toEqual(expect.any(String));
  vault.lock();
  await shutdownCoreStorageClient(dataRoot, { drain: true });
  await restoreDataRootBackup({ dataRoot, backupRoot: backup });
  try {
    // A-FLT-98 ends the grant. It cannot be used to inspect even a known lapse.
    const restoredGrant = await getVaultGrantOffMain(dataRoot, owner, grantId);
    expect(restoredGrant).toMatchObject({ status: 'revoked', endedReason: 'restore' });
    expect(await inspectSession(dataRoot, restoredGrant!)).toBeNull();
    const restored = await readVaultItem(dataRoot, owner, referenceId);
    expect(restored?.materialVersion).toBe(before?.materialVersion);
    expect(restored?.session?.invalidatedAt).toBe(before?.session?.invalidatedAt);
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
  // Damage the replaced side only. The backup and both material versions stay intact.
  const damaged = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  try {
    damaged
      .prepare(
        'UPDATE vault_material SET verified_account=? WHERE reference_id=? AND material_version=?'
      )
      .run('other-account', referenceId, before!.materialVersion); // write-time-exception: Vault cannot assign a conflicting account to the same material version
  } finally {
    damaged.close();
  }
  await expect(restoreDataRootBackup({ dataRoot, backupRoot: backup })).rejects.toThrow(
    /inconsistent vault session/i
  );
});
