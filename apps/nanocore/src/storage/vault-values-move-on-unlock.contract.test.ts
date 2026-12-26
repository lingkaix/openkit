// openkit-test-platform: posix
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { removeSecretsOfWorkspaces } from '../vault/legacy-vault.js';
import {
  advanceVaultReferenceOffMain,
  createVaultGrantOffMain,
  getVaultGrantOffMain,
  getVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
  vaultStorageOperations,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { captureDataRoot } from '../workspace/data-root-capture.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { userDbPath } from './fs-layout.js';
import { oldSecret } from './test-support/legacy-vault.js';
import {
  addUserDatabase,
  createStorageFixture,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { recordUserDatabase } from './user-database.js';
import { workspaceTarget } from './workspace-target.js';

const actor = { kind: 'user', id: allocateEntityId('usr') } as const;
const masterKey = randomBytes(32);
const server = { ownerScope: 'server' } as const;
const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'primary' } as const;
let fixture: StorageFixture;
let state: ReturnType<typeof createVaultUnlockState>;
let dataRoot: string;
let owner: { ownerScope: 'workspace'; workspaceId: string };
let now: string;
beforeEach(() => {
  fixture = createStorageFixture([actor.id]);
  dataRoot = fixture.dataRoot;
  owner = { ownerScope: 'workspace', workspaceId: fixture.workspaceId };
  now = '2026-12-26T00:00:00.000Z';
  state = createVaultUnlockState({ dataRoot, now: () => now });
});
afterEach(async () => {
  vi.restoreAllMocks();
  state.lock();
  await fixture.close();
});
const old = () => oldSecret(fixture.workspace, dataRoot, masterKey, owner);
const opens = async ({ input, material }: ReturnType<typeof oldSecret>) =>
  Buffer.from(await state.backend().resolve(input)).equals(material);
const unlock = () => state.unlock({ masterKey });
const status = async ({ input }: ReturnType<typeof oldSecret>) =>
  (await getVaultReferenceOffMain(dataRoot, input.owner, input.referenceId))?.status;

// A-VLT-1, A-VLT-2, A-VLT-7. The key, the owner's commit and the one-way upgrade.
it('waits for the right key and carries committed bytes and both active and withdrawn subscription slots', async () => {
  const item = oldSecret(fixture.workspace, dataRoot, masterKey, owner, { prepared: true });
  const active = oldSecret(fixture.core, dataRoot, masterKey, {
    ...server,
    providerSubscriptionAccount: pair,
  });
  const past = oldSecret(
    fixture.core,
    dataRoot,
    masterKey,
    { ...server, providerSubscriptionAccount: { ...pair, accountSlotId: 'past' } },
    { withdrawn: true }
  );
  expect(state.backend().health().state).toBe('locked');
  await expect(state.unlock({ masterKey: randomBytes(32) })).rejects.toThrow();
  expect(existsSync(item.file)).toBe(true);
  expect(await status(item)).toBe('active');
  await unlock();
  expect(await opens(item)).toBe(true);
  expect(await opens(active)).toBe(true);
  expect(existsSync(item.root)).toBe(false);
  state.lock();
  await unlock();
  const inventory = await state.backend().listReferences();
  expect(
    inventory.find((row) => row.reference.referenceId === past.input.referenceId)
  ).toMatchObject({
    reference: { status: 'revoked' },
    providerSubscriptionAccount: { accountSlotId: 'past' },
  });
  expect(
    inventory.find((row) => row.reference.referenceId === active.input.referenceId)
      ?.providerSubscriptionAccount
  ).toEqual(pair);
});

it('keeps a waiting credential on cancellation and ends it on a completed direct sign-in', async () => {
  const item = oldSecret(
    fixture.core,
    dataRoot,
    masterKey,
    { ...server, providerSubscriptionAccount: pair },
    { second: 'ahead' }
  );
  const dir = join(
    dataRoot,
    'server/files/provider-subscriptions',
    pair.subscriptionProviderId,
    'accounts',
    pair.accountSlotId
  );
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, 'account.json'),
    JSON.stringify({
      ...pair,
      schemaVersion: 1,
      createdAt: now,
      updatedAt: now,
      status: 'logged_in',
      vaultReferenceId: item.input.referenceId,
    }),
    { mode: 0o600 }
  );
  await unlock();
  const accounts = new ProviderSubscriptionAccountManager({
    coreDb: { dataRoot },
    vaultBackend: () => state.backend(),
    onReferenceRevoked: async () => {},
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
  expect(cancelled.status).toBe('unavailable');
  expect(await status(item)).toBe('active');
  expect(existsSync(item.file)).toBe(true);

  cancel = false;
  await accounts.startLogin(pair);
  await vi.waitFor(async () => expect((await accounts.getStatus(pair)).status).toBe('logged_in'), {
    timeout: 10000,
  });
  expect(await status(item)).toBe('revoked');
  expect(existsSync(item.dir)).toBe(false);
  expect(await handle.credentials.read(pair.subscriptionProviderId)).toMatchObject({
    type: 'oauth',
    access: 'synthetic-new',
  });
});

it('keeps a held owner intact while another moves and completes it on the next unlock', async () => {
  const held = old();
  const other = oldSecret(fixture.core, dataRoot, masterKey, server);
  const client = getCoreStorageClient(dataRoot);
  fixture.workspace.close();
  await client.withWorkspaceFreeze(owner.workspaceId, async () => {
    await unlock();
  });
  expect(existsSync(held.file)).toBe(true);
  expect(await opens(other)).toBe(true);
  expect(existsSync(other.dir)).toBe(false);
  await unlock();
  expect(await opens(held)).toBe(true);
  expect(existsSync(held.root)).toBe(false);
});

it('ends only a damaged entry and its grants, reports it, and leaves a grace period alone', async () => {
  const good = old(),
    bad = old();
  const later = oldSecret(fixture.workspace, dataRoot, masterKey, owner, {
    grace: '2026-12-26T01:00:00.000Z',
  });
  const grantId = allocateEntityId('grant');
  await createVaultGrantOffMain(dataRoot, {
    ...owner,
    grantId,
    vaultReferenceId: bad.input.referenceId,
    allowedInjectionPaths: ['file'],
    lifetime: 'workspace',
  });
  const corrupted = JSON.parse(readFileSync(bad.file, 'utf8'));
  corrupted.tag = randomBytes(16).toString('base64');
  writeFileSync(bad.file, JSON.stringify(corrupted));
  await unlock();
  expect(state.backend().health().diagnostic).toContain('enter');
  expect(await opens(good)).toBe(true);
  expect(await status(bad)).toBe('unbound');
  expect((await getVaultGrantOffMain(dataRoot, owner, grantId))?.status).toBe('revoked');
  expect(existsSync(bad.file)).toBe(true);
  expect(await status(later)).toBe('active');
  expect(existsSync(later.file)).toBe(true);
  now = '2026-12-26T02:00:00.000Z';
  await unlock();
  expect(await opens(later)).toBe(true);
});

it('keeps a storage fault separate from a damaged value', async () => {
  const item = old();
  fixture.workspace.exec(
    "CREATE TRIGGER busy BEFORE INSERT ON vault_material BEGIN SELECT RAISE(ABORT,'busy'); END"
  );
  await unlock();
  expect(await status(item)).toBe('active');
  expect(existsSync(item.file)).toBe(true);
  fixture.workspace.exec('DROP TRIGGER busy');
  chmodSync(item.file, 0o644);
  await unlock();
  expect(await status(item)).toBe('active');
  chmodSync(item.file, 0o600);
  await unlock();
  expect(await opens(item)).toBe(true);
});

it('lets a withdrawal win during conversion and removes the file even while locked', async () => {
  const item = old();
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  vi.spyOn(client, 'write').mockImplementation(async (target, op, input, options) => {
    if (op === vaultStorageOperations.ops.materialMove)
      await revokeVaultReferenceOffMain(dataRoot, { actor, ...item.input });
    return write(target, op, input, options);
  });
  await unlock();
  expect(await status(item)).toBe('revoked');
  await expect(state.backend().resolve(item.input)).rejects.toMatchObject({
    code: 'reference-revoked',
  });
  state.lock();
  expect(await state.backend().erase(item.input)).toBe(true);
  expect(existsSync(item.file)).toBe(false);
});

it('never reads the old value again when the answer after the commit was lost', async () => {
  const item = old();
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  vi.spyOn(client, 'write').mockImplementation(async (target, op, input, options) => {
    const result = await write(target, op, input, options);
    if (op === vaultStorageOperations.ops.materialMove) throw new Error('answer lost');
    return result;
  });
  await unlock();
  expect(existsSync(item.file)).toBe(true);
  writeFileSync(item.file, 'damaged after commit');
  await unlock();
  expect(await opens(item)).toBe(true);
  expect(existsSync(item.root)).toBe(false);
});

it('leaves a different Workspace alone on deletion and finishes an interrupted deletion', () => {
  const item = old();
  const other = oldSecret(fixture.core, dataRoot, masterKey, server);
  removeSecretsOfWorkspaces(item.root, [owner.workspaceId]);
  expect(existsSync(item.dir)).toBe(false);
  expect(existsSync(other.file)).toBe(true);
  renameSync(other.dir, `${other.root}/removed`);
  removeSecretsOfWorkspaces(item.root, [owner.workspaceId]);
  expect(existsSync(`${other.root}/removed`)).toBe(false);
});

it('leaves an old entry of another owner alone when cleaning up a completed move', async () => {
  const item = old();
  const previous = join(dataRoot, 'saved');
  const path = join(item.dir, 'state.json');
  const row = JSON.parse(readFileSync(path, 'utf8'));
  cpSync(item.root, previous, { recursive: true });
  await unlock();
  expect(await opens(item)).toBe(true);
  const withdrawn = old();
  await revokeVaultReferenceOffMain(dataRoot, { ...withdrawn.input, actor });
  cpSync(previous, item.root, { recursive: true });
  row.metadata = server;
  writeFileSync(path, JSON.stringify(row));
  await unlock();
  expect(state.backend().health().diagnostic).toContain('inspection');
  expect(existsSync(item.file)).toBe(true);
  expect(existsSync(withdrawn.dir)).toBe(false);
  expect(await opens(item)).toBe(true);
});

it('refuses stale generations and other writes while converting an archived Workspace', async () => {
  const item = old();
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, owner.workspaceId);
  fixture.workspace.close();
  fixture.core.exec("UPDATE workspace_registry SET lifecycle_state='archived'");
  await unlock();
  expect(existsSync(item.file)).toBe(false);
  await expect(
    client.write({ ...target, generation: 2 }, vaultStorageOperations.ops.materialMove, {
      ...owner,
      entries: [],
    })
  ).rejects.toThrow();
  await expect(
    client.write(target, vaultStorageOperations.ops.referenceRevoke, {
      ...owner,
      referenceId: item.input.referenceId,
      actor,
    })
  ).rejects.toThrow();
  fixture.core.exec("UPDATE workspace_registry SET lifecycle_state='active'");
  expect(await opens(item)).toBe(true);
});

it('refuses a missing or unsafe header and an unsafe store without altering the entries', async () => {
  const item = old();
  const saved = `${item.header}.saved`;
  renameSync(item.header, saved);
  await expect(unlock()).rejects.toThrow();
  symlinkSync(saved, item.header);
  await expect(unlock()).rejects.toThrow();
  unlinkSync(item.header);
  renameSync(saved, item.header);
  chmodSync(item.root, 0o755);
  await expect(unlock()).rejects.toThrow();
  expect(state.backend().health().state).toBe('locked');
  expect(existsSync(item.file)).toBe(true);
  expect(await status(item)).toBe('active');
});

it('never follows a reference link and refuses to report deletion for an unknown owner', async () => {
  const item = old();
  const elsewhere = join(dataRoot, 'outside');
  renameSync(item.dir, elsewhere);
  symlinkSync(elsewhere, item.dir);
  await unlock();
  expect(await status(item)).toBe('active');
  const known = old();
  expect(() => removeSecretsOfWorkspaces(item.root, [owner.workspaceId])).toThrow();
  expect(existsSync(known.file)).toBe(false);
  expect(existsSync(join(elsewhere, '1.enc'))).toBe(true);
});

it('keeps disputed entries closed, listed and replaceable with their grants intact', async () => {
  const later = oldSecret(fixture.workspace, dataRoot, masterKey, owner, { second: 'ahead' });
  const unknown = old(),
    broken = old(),
    revoked = old(),
    other = old();
  for (const item of [unknown, broken, revoked]) {
    const path = join(item.dir, 'state.json');
    const row = JSON.parse(readFileSync(path, 'utf8'));
    if (item === unknown) row.schemaVersion = 2;
    if (item === revoked) row.revoked = true;
    writeFileSync(path, item === broken ? '{' : JSON.stringify(row));
  }
  fixture.workspace
    .prepare("UPDATE vault_references SET backend_locator='other' WHERE reference_id=?")
    .run(other.input.referenceId);
  const grantId = allocateEntityId('grant');
  await createVaultGrantOffMain(dataRoot, {
    ...owner,
    grantId,
    vaultReferenceId: later.input.referenceId,
    allowedInjectionPaths: ['file'],
    lifetime: 'workspace',
  });
  await unlock();
  for (const item of [later, unknown, broken, revoked, other]) {
    expect(await status(item)).toBe('active');
    expect(existsSync(item.file)).toBe(true);
    await expect(state.backend().resolve(item.input)).rejects.toThrow();
  }
  const reference = await getVaultReferenceOffMain(dataRoot, owner, later.input.referenceId);
  const material = randomBytes(32);
  await state.backend().rotate({ reference: reference!, material }, (currentVersion, sealed) =>
    advanceVaultReferenceOffMain(dataRoot, {
      owner,
      referenceId: later.input.referenceId,
      currentVersion,
      expectedWriterGeneration: 0,
      sealed,
    })
  );
  expect(await opens({ ...later, material })).toBe(true);
  expect(existsSync(later.dir)).toBe(false);
  expect((await getVaultGrantOffMain(dataRoot, owner, grantId))?.status).toBe('active');
});

it('removes the old entry when a replacement reaches the owner first', async () => {
  const initial = old();
  await unlock();
  const item = old();
  const reference = await getVaultReferenceOffMain(dataRoot, owner, item.input.referenceId);
  const material = randomBytes(67);
  await state.backend().rotate({ reference: reference!, material }, (currentVersion, sealed) =>
    advanceVaultReferenceOffMain(dataRoot, {
      owner,
      referenceId: item.input.referenceId,
      currentVersion,
      expectedWriterGeneration: 0,
      sealed,
    })
  );
  expect(existsSync(item.file)).toBe(false);
  expect(await opens({ ...item, material })).toBe(true);
  expect(await opens(initial)).toBe(true);
});

it('opens the login of a disabled User in a previously unopened database with no locator', async () => {
  const person = { ownerScope: 'user', userId: actor.id } as const;
  fixture.core
    .prepare(
      "INSERT INTO users (id, display_name, email, status, disabled_at) VALUES (?, 'Example', 'example', 'disabled', ?)"
    )
    .run(actor.id, now);
  const unused = allocateEntityId('usr');
  fixture.core
    .prepare("INSERT INTO users (id, display_name, email) VALUES (?, 'Unused', 'unused')")
    .run(unused);
  addUserDatabase(fixture, actor.id);
  recordUserDatabase(fixture.core, actor.id);
  const db = new Database(userDbPath(dataRoot, actor.id));
  const item = oldSecret(db, dataRoot, masterKey, person);
  db.close();
  await unlock();
  expect(existsSync(item.file)).toBe(false);
  expect(existsSync(userDbPath(dataRoot, unused))).toBe(false);
  fixture.core.exec("UPDATE users SET status='active', disabled_at=NULL");
  expect(await opens(item)).toBe(true);
});

it('moves escaped text, multi-byte text and binary values beyond the input limit byte for byte', async () => {
  const items = [
    Buffer.from('"\\'.repeat(32768)),
    Buffer.from('世界'.repeat(32768)),
    randomBytes(1024 * 1024 + 1),
  ].map((material) => oldSecret(fixture.workspace, dataRoot, masterKey, owner, { material }));
  await unlock();
  for (const item of items) expect(await opens(item)).toBe(true);
});

it('opens every value from a whole deployment copy started while one owner has moved and another has not', async () => {
  const moved = oldSecret(fixture.core, dataRoot, masterKey, server);
  const pending = old();
  fixture.workspace.close();
  fixture.core.close();
  const backupRoot = mkdtempSync(join(tmpdir(), 'whole-vault-'));
  const client = getCoreStorageClient(dataRoot);
  const write = client.write.bind(client);
  let completed: Promise<unknown> | undefined;
  vi.spyOn(client, 'write').mockImplementation(async (target, op, input, options) => {
    if (op === vaultStorageOperations.ops.materialMove && target.dbKey !== 'core') {
      const earlier = await captureDataRoot({ dataRoot, backupRoot, isHeld: false, earlier: null });
      completed = client.withoutFileWriters(async () => {
        await client.closeDb('*');
        return captureDataRoot({ dataRoot, backupRoot, isHeld: true, earlier });
      });
    }
    return write(target, op, input, options);
  });
  const restored = createVaultUnlockState({ dataRoot: backupRoot });
  try {
    await unlock();
    expect(completed).toBeDefined();
    await completed;
    const vault = await restored.unlock({ masterKey });
    for (const { input, material } of [moved, pending])
      expect(Buffer.from(await vault.resolve(input)).equals(material)).toBe(true);
  } finally {
    restored.lock();
    await getCoreStorageClient(backupRoot).closeDb('*');
    rmSync(backupRoot, { recursive: true, force: true });
  }
});

it('discards only an uncommitted first version and leaves a published orphan for inspection', async () => {
  const [broken, extra] = [0, 1]
    .map(() => oldSecret(fixture.workspace, dataRoot, masterKey, owner, { prepared: true }))
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  writeFileSync(broken!.file, '{');
  const published = old();
  fixture.workspace.exec('DELETE FROM vault_references');
  const live = old();
  await unlock();
  expect(await opens(live)).toBe(true);
  expect(existsSync(extra!.file)).toBe(false);
  expect(existsSync(broken!.file)).toBe(true);
  expect(existsSync(published.file)).toBe(true);
  expect(state.backend().health().diagnostic).toContain('inspection');
});

it('names an unreadable owner when the first key check cannot be made', async () => {
  fixture.workspace.close();
  const target = await workspaceTarget(dataRoot, owner.workspaceId);
  renameSync(target.dbPath, `${target.dbPath}.away`);
  await expect(unlock()).rejects.toThrow(owner.workspaceId);
  expect(state.backend().health().state).toBe('locked');
});

it('leaves a lost User database and its old files alone until it is available', async () => {
  const userId = allocateEntityId('usr');
  fixture.core
    .prepare("INSERT INTO users (id, display_name, email) VALUES (?, 'Held', 'held')")
    .run(userId);
  addUserDatabase(fixture, userId);
  const path = userDbPath(dataRoot, userId);
  const db = new Database(path);
  const held = oldSecret(db, dataRoot, masterKey, { ownerScope: 'user', userId });
  db.close();
  recordUserDatabase(fixture.core, userId);
  const temporary = `${path}.away`;
  renameSync(path, temporary);
  const other = old();
  await unlock();
  expect(state.backend().health().diagnostic).toContain('inspection');
  expect(existsSync(path)).toBe(false);
  expect(existsSync(held.file)).toBe(true);
  expect(await opens(other)).toBe(true);
  renameSync(temporary, path);
  await unlock();
  expect(await opens(held)).toBe(true);
  expect(existsSync(held.root)).toBe(false);
});

it.each([false, true])(
  'closes a damaged Login even when the Workspace holding its grant is frozen (%s)',
  async (held) => {
    const userId = actor.id;
    fixture.core
      .prepare("INSERT INTO users (id, display_name, email) VALUES (?, 'Example', 'example')")
      .run(userId);
    addUserDatabase(fixture, userId);
    const db = new Database(userDbPath(dataRoot, userId));
    const item = oldSecret(db, dataRoot, masterKey, { ownerScope: 'user', userId });
    db.close();
    recordUserDatabase(fixture.core, userId);
    const grantId = allocateEntityId('grant');
    await createVaultGrantOffMain(dataRoot, {
      ...owner,
      grantId,
      vaultReferenceId: item.input.referenceId,
      allowedInjectionPaths: ['runtime-token'],
      lifetime: 'workspace',
    });
    writeFileSync(item.file, 'damaged');
    if (held) {
      fixture.workspace.close();
      await getCoreStorageClient(dataRoot).withWorkspaceFreeze(owner.workspaceId, unlock);
    } else await unlock();
    expect(await status(item)).toBe('unbound');
    await expect(state.backend().resolve(item.input)).rejects.toMatchObject({
      code: 'reference-revoked',
    });
    if (!held) {
      expect((await getVaultGrantOffMain(dataRoot, owner, grantId))?.status).toBe('revoked');
      expect(fixture.workspace.prepare('SELECT ended_reason FROM vault_grants').pluck().get()).toBe(
        'unbound'
      );
    }
  }
);
