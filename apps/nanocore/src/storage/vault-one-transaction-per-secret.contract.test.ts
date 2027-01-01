// openkit-test-platform: posix

import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { revokeVaultProviderCredential } from '../providers/vault-credential-resolver.js';
import { readSubscriptionBase } from '../test-support/runtime-config.js';
import { fixtureMaterial } from '../test-support/vault-values.js';
import { makeVaultHistoryInert } from '../vault/vault-portable.js';
import {
  advanceVaultReferenceOffMain,
  createVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { snapshotSqliteToPortableCopy } from './migrate.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

// A-VLT-1, A-VLT-2, A-VLT-7, A-VLT-16. Check the stored outcome after an interruption.
let fixture: StorageFixture;
let state: ReturnType<typeof createVaultUnlockState>;
const masterKey = randomBytes(32);
const actor = { kind: 'user', id: allocateEntityId('usr') } as const;
const first = randomBytes(77);
beforeEach(() => {
  fixture = createStorageFixture([actor.id]);
  state = createVaultUnlockState(fixture);
});
afterEach(async () => {
  vi.restoreAllMocks();
  state.lock();
  await fixture.close();
});

async function create(referenceId = allocateEntityId('vault'), server = false) {
  const owner = server
    ? ({ ownerScope: 'server' } as const)
    : ({ ownerScope: 'workspace', workspaceId: fixture.workspaceId } as const);
  const reference = await state
    .backend()
    .store({ referenceId, metadata: owner, material: first }, async (_version, sealed) => {
      const created = await createVaultReferenceOffMain(fixture.dataRoot, {
        referenceId,
        actor,
        ...owner,
        displayName: 'Example',
        secretKind: server ? 'provider-api-key' : 'api-key',
        sealed,
      });
      return created.reference;
    });
  return { reference, owner, input: { referenceId, owner } };
}

it('checks the key before the first value and keeps an old handle locked', async () => {
  const handle = await state.unlock({ masterKey });
  state.lock();
  await expect(state.unlock({ masterKey: randomBytes(32) })).rejects.toMatchObject({
    code: 'backend-unavailable',
  });
  expect(state.backend().health().state).toBe('locked');
  await state.unlock({ masterKey });
  const { input } = await create();
  await expect(handle.resolve(input)).rejects.toMatchObject({ code: 'vault-locked' });
  expect(existsSync(join(fixture.dataRoot, 'server', 'vault'))).toBe(false);
});

it('rolls back the item and value together when creation, replacement or withdrawal stops', async () => {
  const vault = await state.unlock({ masterKey });
  const { workspace, dataRoot } = fixture;
  const id = allocateEntityId('vault');
  const fail = (event: string) =>
    workspace.exec(
      `CREATE TRIGGER stop_write AFTER ${event} ON vault_material BEGIN SELECT RAISE(ABORT,'stopped'); END`
    );
  const resume = () => workspace.exec('DROP TRIGGER stop_write');
  fail('INSERT');
  await expect(create(id)).rejects.toThrow();
  resume();
  const { reference, owner, input } = await create(id);
  const second = randomBytes(71);
  const change = () =>
    vault.rotate({ reference, material: second }, (currentVersion, sealed) =>
      advanceVaultReferenceOffMain(dataRoot, {
        referenceId: id,
        owner,
        currentVersion,
        sealed,
        expectedWriterGeneration: 0,
      })
    );
  const matches = async (bytes: Buffer) => Buffer.from(await vault.resolve(input)).equals(bytes);
  fail('UPDATE');
  await expect(change()).rejects.toThrow();
  expect(await matches(first)).toBe(true);
  resume();
  const changes = await Promise.allSettled([change(), change()]);
  expect(changes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(await matches(second)).toBe(true);
  await expect(vault.resolve({ ...input, version: 1 })).rejects.toMatchObject({
    code: 'version-expired',
  });
  fail('DELETE');
  await expect(revokeVaultReferenceOffMain(dataRoot, { actor, ...input })).rejects.toThrow();
  resume();
  expect(await matches(second)).toBe(true);
});

it('confirms a repeated version only for the same encrypted value', async () => {
  await state.unlock({ masterKey });
  const { reference, owner, input } = await create();
  const { dataRoot } = fixture;
  const version = reference.currentVersion + 1;
  const sealed = fixtureMaterial(owner, input.referenceId, version);
  const repeat = (value: typeof sealed) =>
    advanceVaultReferenceOffMain(dataRoot, {
      ...input,
      currentVersion: version,
      expectedWriterGeneration: 0,
      sealed: value,
    });
  await repeat(sealed);
  expect((await repeat(sealed)).currentVersion).toBe(version);
  const other = fixtureMaterial(owner, input.referenceId, version);
  await expect(repeat({ ...sealed, nonce: other.nonce })).rejects.toThrow();
  await expect(repeat({ ...sealed, ciphertext: other.ciphertext })).rejects.toThrow();
});

it('withdraws while locked, waits for a pinned reader and proves erasure on a repeat', async () => {
  await state.unlock({ masterKey });
  const { input } = await create();
  const { workspace, dataRoot } = fixture;
  const read = () =>
    workspace.prepare('SELECT ciphertext FROM vault_material').pluck().get() as Buffer;
  const bytes = read();
  const inFiles = () =>
    [workspace.name, `${workspace.name}-wal`].some(
      (f) => existsSync(f) && readFileSync(f).includes(bytes)
    );
  const copy = join(dataRoot, 'copy.sqlite');
  snapshotSqliteToPortableCopy(workspace.name, copy, { scrubVault: makeVaultHistoryInert });
  expect(readFileSync(copy).includes(bytes)).toBe(false);
  workspace.exec('BEGIN');
  read();
  const withdraw = async () => {
    await revokeVaultReferenceOffMain(dataRoot, { actor, ...input });
    return state.backend().erase(input);
  };
  try {
    state.lock();
    expect(await withdraw()).toBe(false);
    expect(inFiles()).toBe(true);
    await state.unlock({ masterKey });
    await expect(state.backend().resolve(input)).rejects.toMatchObject({
      code: 'reference-revoked',
    });
  } finally {
    workspace.exec('ROLLBACK');
  }
  expect(await withdraw()).toBe(true);
  expect(inFiles()).toBe(false);
});

it.each([true, false])(
  'keeps a Workspace freeze waiting through the erasure retry (checkpoint succeeds: %s)',
  async (succeeds) => {
    fixture.workspace.close();
    await state.unlock({ masterKey });
    const { input } = await create();
    const { dataRoot, workspaceId } = fixture;
    await revokeVaultReferenceOffMain(dataRoot, { actor, ...input });
    const client = getCoreStorageClient(dataRoot);
    const checkpoint = client.checkpoint.bind(client);
    const busy = Promise.withResolvers<void>();
    const order: string[] = [];
    vi.spyOn(client, 'checkpoint')
      .mockImplementationOnce(async () => {
        busy.resolve();
        return false;
      })
      .mockImplementationOnce(async (target) => {
        const done = await checkpoint(target);
        order.push('retry');
        if (!succeeds) throw new Error('Checkpoint interrupted.');
        return done;
      });
    const proof = state.backend().erase(input);
    await busy.promise;
    const freeze = client.withWorkspaceFreeze(workspaceId, async () => {
      order.push('freeze');
    });
    const [erased] = await Promise.all([proof, freeze]);
    expect(order).toEqual(['retry', 'freeze']);
    expect(erased).toBe(succeeds);
  }
);

it('keeps the administrator who removed a provider on the withdrawn credential', async () => {
  await state.unlock({ masterKey });
  const { reference } = await create(allocateEntityId('vault'), true);
  const { dataRoot, core } = fixture;
  state.lock();
  await revokeVaultProviderCredential(
    { coreDb: { dataRoot }, vaultBackend: () => state.backend() },
    `vault://${reference.referenceId}`,
    actor
  );
  expect(core.prepare('SELECT ended_by_json FROM vault_references').pluck().get()).toBe(
    JSON.stringify(actor)
  );
});

it('keeps the old key on a refused unlock and honors a lock that arrives during an unlock', async () => {
  const handle = await state.unlock({ masterKey });
  const { input } = await create();
  await expect(state.unlock({ masterKey: randomBytes(32) })).rejects.toThrow();
  expect(state.backend()).toBe(handle);
  expect(Buffer.from(await handle.resolve(input)).equals(first)).toBe(true);
  const opening = state.unlock({ masterKey });
  state.lock();
  await expect(opening).rejects.toMatchObject({ code: 'vault-locked' });
  await expect(state.unlock({ masterKey: randomBytes(16) })).rejects.toThrow();
  expect(state.backend().health().state).toBe('locked');
});

it('reports supply independently for each credential after reopening', async () => {
  await state.unlock({ masterKey });
  const ok = await create(allocateEntityId('vault'), true);
  const bad = await create(allocateEntityId('vault'), true);
  fixture.core
    .prepare(
      'UPDATE vault_material SET ciphertext=randomblob(length(ciphertext)) WHERE reference_id=?'
    )
    .run(bad.input.referenceId);
  state.lock();
  const inventory = (await state.unlock({ masterKey })).knownSecrets();
  expect(inventory.get(ok.input.referenceId)?.refusal).toBeNull();
  expect(inventory.get(bad.input.referenceId)?.refusal).toBe('backend-unavailable');
});

it('keeps a committed withdrawal through a stop and refuses erasure proof while another live copy remains', async () => {
  await state.unlock({ masterKey });
  const { input } = await create();
  const { dataRoot, workspace, workspaceId } = fixture;
  const bytes = workspace.prepare('SELECT ciphertext FROM vault_material').pluck().get() as Buffer;
  const predecessor = join(dataRoot, 'workspaces', '.restore', workspaceId, '1', 'predecessor');
  mkdirSync(predecessor, { recursive: true });
  const copy = join(predecessor, 'previous');
  writeFileSync(copy, bytes);
  await revokeVaultReferenceOffMain(dataRoot, { actor, ...input });
  state.lock();
  state = createVaultUnlockState({ dataRoot });
  await state.unlock({ masterKey });
  await expect(state.backend().resolve(input)).rejects.toMatchObject({ code: 'reference-revoked' });
  const repeat = async () => {
    await revokeVaultReferenceOffMain(dataRoot, { actor, ...input });
    return state.backend().erase(input);
  };
  expect(await repeat()).toBe(false);
  unlinkSync(copy);
  rmdirSync(predecessor);
  expect(await repeat()).toBe(true);
});

it('names an unreadable owner when the first key check cannot be made', async () => {
  fixture.workspace.close();
  const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId);
  renameSync(target.dbPath, `${target.dbPath}.away`);
  await expect(state.unlock({ masterKey })).rejects.toThrow(fixture.workspaceId);
  expect(state.backend().health().state).toBe('locked');
});

it('ignores a late sign-in after cancellation and accepts the next completed sign-in', async () => {
  seedFixtureUsers(fixture);
  initializeFixturePolicy(fixture);
  const { dataRoot } = fixture;
  await state.unlock({ masterKey });
  const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' } as const;
  const accounts = new ProviderSubscriptionAccountManager({
    coreDb: { dataRoot },
    vaultBackend: () => state.backend(),
    onReferenceRevoked: async () => {},
  });
  await accounts.createAccount({
    ...pair,
    expectedReadSet: await readSubscriptionBase(dataRoot, pair),
  });
  const handle = await accounts.getPairHandle(pair);
  const oauth = handle.models.getProvider(pair.subscriptionProviderId)!.auth.oauth!;
  let cancel = true;
  vi.spyOn(oauth, 'login').mockImplementation(async (interaction) => {
    interaction.notify({
      type: 'device_code',
      userCode: 'TEST-CODE',
      verificationUri: 'https://auth.example.invalid/device',
    });
    if (cancel)
      await new Promise<void>((resolve) =>
        interaction.signal!.addEventListener('abort', () => resolve(), { once: true })
      );
    // Even if the provider finishes after cancellation, Core must ignore its answer.
    return {
      type: 'oauth' as const,
      access: 'synthetic-new',
      refresh: 'synthetic-refresh',
      expires: Date.now() + 3600000,
      accountId: pair.accountSlotId,
    };
  });
  const started = await accounts.startLogin(pair);
  const cancelled = await accounts.cancelLogin(pair, started.interaction!.interactionId);

  expect(cancelled.status).toBe('logged_out');
  expect(await handle.credentials.read(pair.subscriptionProviderId)).toBeUndefined();

  cancel = false;
  await accounts.startLogin(pair);
  await vi.waitFor(async () => expect((await accounts.getStatus(pair)).status).toBe('logged_in'), {
    timeout: 10000,
  });
  expect(await handle.credentials.read(pair.subscriptionProviderId)).toMatchObject({
    type: 'oauth',
    access: 'synthetic-new',
  });
});
