// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { storedBytes } from '../test-support/vault-values.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { oldSecret } from './test-support/legacy-vault.js';

// A-VLT-7, A-VLT-13, A-VLT-15 and A-VLT-16. Start with committed and disputed legacy entries.
let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
const secrets = { interrupted: '', disputed: '', other: '', withdrawn: '' };

beforeAll(async () => {
  team = await seedTeam();
  const { dataRoot, workspaceId } = team;
  const key = await readFile(await placeVaultKey(dataRoot));
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    { fileMustExist: true }
  );
  try {
    secrets.withdrawn = oldSecret(
      db,
      dataRoot,
      key,
      { ownerScope: 'workspace', workspaceId },
      { withdrawn: true }
    ).input.referenceId;
    for (const name of ['interrupted', 'disputed', 'other'] as const) {
      const second =
        name === 'interrupted' ? 'prepared' : name === 'disputed' ? 'ahead' : undefined;
      secrets[name] = oldSecret(
        db,
        dataRoot,
        key,
        { ownerScope: 'workspace', workspaceId },
        second ? { second } : {}
      ).input.referenceId;
    }
  } finally {
    db.close();
    key.fill(0);
  }
  core = await startCore({ dataRoot: await copyRoot(dataRoot), mode: 'server', identified: true });
}, 120_000);

afterAll(disposeCores);

it('an interrupted replacement changes nothing, and files ahead of Core close only their own secret', async () => {
  const { workspaceId, administrator, owner } = team;
  const { interrupted, disputed, other } = secrets;
  const call = (operation: string, input: object) =>
    core.call(operation, { workspaceId, ...input }, administrator.session);
  const grant = (referenceId: string) =>
    call('vault.grant-create', { referenceId, injectionPath: 'runtime-env' });
  const thread = { workspaceId, name: 'Asks for a grant', visibility: 'workspace' };
  const { id: threadId } = ok(await core.call('thread.create', thread, owner.session));
  const terms = {
    ownerScope: 'workspace',
    lifetime: 'workspace',
    injectionPath: 'gateway-only',
    destination: 'https://tool.example.test',
  };
  const ask = (referenceId: string) => {
    const requestId = randomUUID();
    const input = { workspaceId, threadId, requestId, terms: { ...terms, referenceId } };
    return core.call('vault.grant-request', input, owner.session, requestId);
  };

  // Core never stored version 2, so it discards what was prepared, and the first value works.
  const items = async () =>
    ok(await call('vault.reference-list', {})).items as {
      referenceId: string;
      currentVersion: number;
      status: string;
    }[];
  const item = async (id: string) => (await items()).find((r) => r.referenceId === id);
  expect(await item(interrupted)).toMatchObject({ status: 'active', currentVersion: 1 });
  ok(await grant(interrupted));
  ok(await ask(interrupted));
  ok(await call('vault.secret-rotate', { referenceId: interrupted, material: 'second value' }));
  expect(await item(interrupted)).toMatchObject({ status: 'active', currentVersion: 2 });
  ok(await grant(interrupted));

  // Nothing proves which value was meant here, so Core uses neither and keeps both files.
  expect((await grant(disputed)).status).toBe(409);
  expect((await ask(disputed)).status).toBe(409);
  expect(await item(disputed)).toMatchObject({ status: 'active' });
  ok(await call('vault.secret-rotate', { referenceId: disputed, material: 'replacement' }));
  ok(await grant(disputed));
  ok(await grant(other));
  ok(await ask(other));

  expect(ok(await call('vault.secret-revoke', { referenceId: disputed }))).toMatchObject({
    storedValueErased: true,
  });
  expect((await grant(disputed)).status).toBeGreaterThanOrEqual(400);
  ok(await grant(other));
});

// A-VLT-7. Only a reference that was live when copied may take a new value.
it('keeps both earlier and recorded withdrawals through backup and restore and permits only the live item to be rebound', async () => {
  const { workspaceId, administrator } = team;
  const copy = await startCore({
    dataRoot: await copyRoot(team.dataRoot),
    mode: 'server',
    identified: true,
  });
  const call = (operation: string, input: object = {}) =>
    copy.call(operation, { workspaceId, ...input }, administrator.session);
  const withdrawn = secrets.interrupted;
  const live = secrets.other;
  ok(await call('vault.secret-revoke', { referenceId: withdrawn }));
  const backupId = allocateEntityId('wsbak');
  ok(await call('workspace.backup-capture', { backupId, purpose: 'backup' }));
  ok(await call('workspace.archive'));
  ok(await call('workspace.backup-restore', { backupId, acknowledgeLostSafety: true }));
  const { items } = ok(await call('vault.reference-list')) as {
    items: { referenceId: string; status: string }[];
  };
  const status = (id: string) => items.find((item) => item.referenceId === id)?.status;
  const rebind = (referenceId: string) =>
    call('vault.reference-rebind', {
      referenceId,
      materialBase64: Buffer.from(randomUUID()).toString('base64'),
    });
  for (const id of [secrets.withdrawn, withdrawn]) {
    expect(status(id)).toBe('revoked');
    expect(await rebind(id)).toMatchObject({
      status: 409,
      body: { code: 'vault_reference_not_unbound' },
    });
  }
  expect(status(live)).toBe('unbound');
  expect(ok(await rebind(live)).status).toBe('active');
}, 120_000);

// A-VLT-7. The actor admitted to delete a profile also ends its key.
it('records the administrator Token and its responsible person on provider removal', async () => {
  const caller = await openOperator(core, team.administrator);
  const referenceId = allocateEntityId('vault');
  const id = 'providers/example.provider.jsonc';
  const content = JSON.stringify({
    schemaVersion: 1,
    id: 'example',
    displayName: 'Example',
    kind: 'custom',
    baseUrl: 'https://example.org/api/v1',
    models: ['example'],
    defaultModel: 'example',
    secretRef: `vault://${referenceId}`,
  });
  const { file } = ok(
    await core.call('runtime.file-create', { id, kind: 'provider', content }, caller)
  );
  ok(
    await core.call(
      'vault.provider-api-key-set',
      { providerId: 'example', apiKey: randomUUID() },
      caller
    )
  );
  ok(
    await core.call(
      'runtime.file-delete',
      { id, kind: 'provider', expectedRevision: file.revision },
      caller
    )
  );
  const db = new Database(coreDbPath(core.dataRoot), { readonly: true });
  try {
    const row = db
      .prepare('SELECT created_by_json, ended_by_json FROM vault_references WHERE reference_id=?')
      .get(referenceId) as { created_by_json: string; ended_by_json: string };
    expect(JSON.parse(row.ended_by_json)).toMatchObject({
      kind: 'integration',
      responsibleUserId: team.administrator.userId,
    });
    expect(row.ended_by_json).toBe(row.created_by_json);
  } finally {
    db.close();
  }
});

// A-VLT-2, A-VLT-7. Only the account that owns the old reference can replace it.
it('lists, removes and replaces unavailable subscription credentials independently', async () => {
  const dataRoot = join(await fixtureRoot(), 'data');
  await mkdir(join(dataRoot, 'config'), { recursive: true, mode: 0o700 });
  await writeFile(join(dataRoot, 'config', 'server.jsonc'), JSON.stringify({ schemaVersion: 1 }));
  const key = await readFile(await placeVaultKey(dataRoot));
  let local = await startCore({ dataRoot });
  const provider = { subscriptionProviderId: 'xai' } as const;
  const pair = (accountSlotId: string) => ({ ...provider, accountSlotId });
  const call = async (name: string, input: Readonly<Record<string, unknown>>) =>
    ok(await local.call(`provider-subscription.${name}`, input));
  const signIn = (id: string) =>
    call('login-import', {
      ...pair(id),
      credential: {
        type: 'oauth',
        access: randomUUID(),
        refresh: randomUUID(),
        expires: Date.now() + 3600000,
      },
    });
  for (const id of ['bad', 'good', 'waiting']) await call('account-create', pair(id));
  await signIn('good');
  await local.stop();
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  const seed = async (id: string) => {
    const item = oldSecret(
      db,
      dataRoot,
      key,
      { ownerScope: 'server', providerSubscriptionAccount: pair(id) },
      // One committed entry never published its state, so only the account can identify its slot.
      id === 'waiting' ? { second: 'ahead' } : { prepared: true }
    );
    const path = join(
      dataRoot,
      'server/files/provider-subscriptions/xai/accounts',
      id,
      'account.json'
    );
    const record = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(
      path,
      JSON.stringify({ ...record, status: 'logged_in', vaultReferenceId: item.input.referenceId })
    );
    return item;
  };
  const [bad, waiting] = await Promise.all([seed('bad'), seed('waiting')]).finally(() => {
    db.close();
    key.fill(0);
  });
  await writeFile(bad.file, '{');
  local = await startCore({ dataRoot });
  const accounts = async () => (await call('account-list', provider)).accounts;
  expect(await accounts()).toMatchObject([
    { accountSlotId: 'bad', status: 'unavailable' },
    { accountSlotId: 'good', status: 'logged_in' },
    { accountSlotId: 'waiting', status: 'unavailable' },
  ]);
  expect((await call('account-status', pair('waiting'))).status).toBe('unavailable');
  await call('account-delete', pair('bad'));
  expect(existsSync(bad.dir)).toBe(false);
  expect((await call('account-logout', pair('waiting'))).status).toBe('logged_out');
  expect(existsSync(waiting.dir)).toBe(false);
  await signIn('waiting');
  expect(await accounts()).toMatchObject([
    { accountSlotId: 'good', status: 'logged_in' },
    { accountSlotId: 'waiting', status: 'logged_in' },
  ]);
}, 120_000);

/** Inspect the retained ciphertext of a synthetic Workspace without asking the running Vault for it. */
function storedWorkspaceValues(dataRoot: string, workspaceId: string, generation = 1) {
  const path = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    generation
  );
  if (!existsSync(path)) return new Map<string, Buffer>();
  const db = new Database(path, { readonly: true });
  try {
    const rows = db.prepare('SELECT reference_id,ciphertext FROM vault_material').all() as {
      reference_id: string;
      ciphertext: Buffer;
    }[];
    return new Map(rows.map((row) => [row.reference_id, row.ciphertext]));
  } finally {
    db.close();
  }
}

/** A long read keeps the previous value in the Workspace log until the reader finishes. */
function holdWorkspaceValues(dataRoot: string, workspaceId: string, generation: number) {
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, generation),
    { readonly: true }
  );
  db.exec('BEGIN');
  db.prepare('SELECT ciphertext FROM vault_material').all();
  return () => {
    db.close();
  };
}

// A-VLT-2 and A-VLT-7. A live reader keeps the previous snapshot through a withdrawal.
// Acceptance #16 & #17: withdrawing an unbound secret after Workspace restore, and locked-Vault erasure.
it('withdraws restored and locked values and waits for a reader before confirming erasure', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  let core = await startCore({ dataRoot, mode: 'server', identified: true });
  const { administrator, owner } = team;
  const createdWs = ok(
    await core.call('workspace.create', { name: 'Restore + lock check' }, owner.session)
  );
  const workspaceId = (createdWs.workspaceId ?? createdWs.id) as string;

  // A Workspace backup omits encrypted values, including the bytes in free pages.
  const restoreSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `unbound-${randomUUID()}` },
      administrator.session
    )
  ) as { referenceId: string };
  const original = storedWorkspaceValues(dataRoot, workspaceId).get(restoreSecret.referenceId)!;
  expect(original).toBeDefined();
  const backupId = allocateEntityId('wsbak');
  ok(
    await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId, purpose: 'backup' },
      administrator.session
    )
  );
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, administrator.session)
  );
  for (const copyId of [backupId, exportId]) {
    const copy = await storedBytes(core, copyId);
    expect(copy.includes(restoreSecret.referenceId)).toBe(true);
    expect(copy.includes(original)).toBe(false);
    expect(copy.includes(original.toString('base64'))).toBe(false);
  }
  ok(await core.call('workspace.archive', { workspaceId }, administrator.session));
  ok(
    await core.call(
      'workspace.backup-restore',
      { workspaceId, backupId, acknowledgeLostSafety: true },
      administrator.session
    )
  );
  const refsAfterRestore = ok(
    await core.call('vault.reference-list', { workspaceId }, owner.session)
  ).items as { referenceId: string; status: string }[];
  expect(
    refsAfterRestore.find((item) => item.referenceId === restoreSecret.referenceId)?.status
  ).toBe('unbound');
  const revokedUnbound = ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: restoreSecret.referenceId },
      owner.session
    )
  );
  expect(revokedUnbound).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
  });
  expect((await storedBytes(core)).includes(original)).toBe(false);

  // A locked Vault can remove an encrypted value without opening it.
  const lockedSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `locked-${randomUUID()}` },
      administrator.session
    )
  ) as { referenceId: string };
  const bytes = storedWorkspaceValues(dataRoot, workspaceId, 2).get(lockedSecret.referenceId)!;
  expect(bytes).toBeDefined();
  ok(await core.call('vault.lock', {}, administrator.session));
  const revokedLocked = ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: lockedSecret.referenceId },
      administrator.session
    )
  );
  expect(revokedLocked).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
  });
  expect((await storedBytes(core)).includes(bytes)).toBe(false);
  ok(await core.call('vault.unlock', {}, administrator.session));

  // Another reader may still have the old snapshot even when new reads cannot see it.
  const protectedSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: `unremovable-${randomUUID()}` },
      administrator.session
    )
  ) as { referenceId: string };
  const previous = storedWorkspaceValues(dataRoot, workspaceId, 2).get(
    protectedSecret.referenceId
  )!;
  expect(previous).toBeDefined();
  const release = holdWorkspaceValues(dataRoot, workspaceId, 2);
  const withdraw = async () =>
    ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: protectedSecret.referenceId },
        administrator.session
      )
    );
  try {
    expect(await withdraw()).toMatchObject({ status: 'revoked', storedValueErased: false });
    expect((await storedBytes(core)).includes(previous)).toBe(true);
    await core.kill();
  } finally {
    release();
  }
  core = await startCore({ dataRoot, mode: 'server', identified: true });
  expect(await withdraw()).toMatchObject({ status: 'revoked', storedValueErased: true });
  expect((await storedBytes(core)).includes(previous)).toBe(false);
}, 120_000);
