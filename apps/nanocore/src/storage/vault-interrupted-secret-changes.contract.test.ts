// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';

import { join, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { formatSubscriptionInstanceId } from '@openkit/config-schema/provider-subscription';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { providerKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  copyRoot,
  daysPastMidnight,
  disposeCores,
  fixtureRoot,
  mergeBootConfig,
  ok,
  readStandingConfig,
  reviewStandingRemoval,
  type StandingConfigHead,
  seedTeam,
  snapshotDataRoot,
  startCore,
} from '../test-support/core-process.js';
import { dailyBackupIsMade } from '../test-support/outside-host.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { installWorkspaceMoveCopy, storedBytes } from '../test-support/vault-values.js';
import { readVaultItem } from '../vault/vault-storage.js';
import {
  WORKSPACE_BACKUP_MANIFEST_FILE,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, workspaceGenerationPath } from './fs-layout.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH } from './migrate.js';

// A-VLT-7, A-VLT-13, A-VLT-15 and A-VLT-16. Start with current owner records and one missing value.
let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;
const secrets = { activeItem: '', missing: '', other: '', withdrawn: '' };

beforeAll(async () => {
  team = await seedTeam();
  const { dataRoot, workspaceId } = team;
  await placeVaultKey(dataRoot);
  const setup = await startCore({ dataRoot, mode: 'server', identified: true });
  try {
    for (const name of ['activeItem', 'missing', 'other', 'withdrawn'] as const) {
      const created = ok(
        await setup.call(
          'vault.secret-create',
          { workspaceId, secretKind: 'github-token', material: randomUUID(), workersMayHold: true },
          team.administrator.session
        )
      );
      secrets[name] = created.referenceId as string;
    }
    ok(
      await setup.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: secrets.withdrawn },
        team.administrator.session
      )
    );
  } finally {
    await setup.stop();
  }
  const db = new Database(
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1),
    { fileMustExist: true }
  );
  try {
    expect(
      db.prepare('DELETE FROM vault_material WHERE reference_id = ?').run(secrets.missing).changes
    ).toBe(1);
  } finally {
    db.close();
  }
  core = await startCore({ dataRoot: await copyRoot(dataRoot), mode: 'server', identified: true });
}, 120_000);

afterAll(disposeCores);

it('missing material blocks only its own item until a new value is stored', async () => {
  const { workspaceId, administrator, owner } = team;
  const { activeItem, missing, other } = secrets;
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

  const items = async () =>
    ok(await call('vault.reference-list', {})).items as {
      referenceId: string;
      currentVersion: number;
      status: string;
    }[];
  const item = async (id: string) => (await items()).find((r) => r.referenceId === id);
  expect(await item(activeItem)).toMatchObject({ status: 'active', currentVersion: 1 });
  ok(await grant(activeItem));
  ok(await ask(activeItem));
  ok(await call('vault.secret-rotate', { referenceId: activeItem, material: 'second value' }));
  expect(await item(activeItem)).toMatchObject({ status: 'active', currentVersion: 2 });
  ok(await grant(activeItem));

  expect((await grant(missing)).status).toBe(409);
  expect((await ask(missing)).status).toBe(409);
  expect(await item(missing)).toMatchObject({ status: 'active' });
  ok(await call('vault.secret-rotate', { referenceId: missing, material: randomUUID() }));
  ok(await grant(missing));
  ok(await grant(other));
  ok(await ask(other));

  expect(ok(await call('vault.secret-revoke', { referenceId: missing }))).toMatchObject({
    storedValueErased: true,
  });
  expect((await grant(missing)).status).toBeGreaterThanOrEqual(400);
  ok(await grant(other));
});

// A-VLT-7. A restore keeps the state of each item.
it('keeps both earlier and recorded withdrawals and the live item through backup and restore', async () => {
  const { workspaceId, administrator } = team;
  const copy = await startCore({
    dataRoot: await copyRoot(team.dataRoot),
    mode: 'server',
    identified: true,
  });
  const call = (operation: string, input: object = {}) =>
    copy.call(operation, { workspaceId, ...input }, administrator.session);
  const withdrawn = secrets.activeItem;
  const live = secrets.other;
  ok(await call('vault.secret-revoke', { referenceId: withdrawn }));
  const backupId = allocateEntityId('wsbak');
  ok(await call('workspace.backup-capture', { backupId, purpose: 'backup' }));
  ok(await call('workspace.archive'));
  ok(
    await call(
      'workspace.backup-restore',
      await reviewedRestore(copy, workspaceId, backupId, administrator.session)
    )
  );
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
  expect(status(live)).toBe('active');
  expect(await rebind(live)).toMatchObject({
    status: 409,
    body: { code: 'vault_reference_not_unbound' },
  });
  ok(await call('vault.grant-create', { referenceId: live, injectionPath: 'runtime-env' }));
}, 120_000);

type ProviderKeyBinding =
  | { readonly secretRef: string; readonly state: 'absent' }
  | { readonly secretRef: string; readonly state: 'active'; readonly materialVersion: number };

interface ProviderReadWithBinding extends StandingConfigHead {
  readonly document: Record<string, unknown> | null;
  readonly providerKeyBinding?: ProviderKeyBinding;
}

function readStoppedProviderHead(
  dataRoot: string,
  key: {
    readonly scopeKind: 'server';
    readonly ownerId: 'server';
    readonly kind: 'provider';
    readonly instanceId: string;
  }
) {
  const db = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const sql: ConfigSqlHandle = {
      get: <T = Record<string, unknown>>(statement: string, ...params: unknown[]) =>
        db.prepare(statement).get(...params) as T | undefined,
      all: <T = Record<string, unknown>>(statement: string, ...params: unknown[]) =>
        db.prepare(statement).all(...params) as T[],
      run: () => {
        throw new Error('Read-only inspection handle cannot write.');
      },
    };
    return readConfigHeadInTx(sql, providerKindDescriptor, key);
  } finally {
    db.close();
  }
}

async function stoppedProviderWithKey() {
  const dataRoot = await copyRoot(team.dataRoot);
  const session = team.administrator.session;
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server' as const,
    kind: 'provider' as const,
    instanceId: 'openrouter',
  };
  const first = await startCore({ dataRoot, mode: 'server' });
  const initial = await readStandingConfig(first, session, key);
  const secretRef = initial.document.credentialSource.secretRef as string;
  ok(
    await first.call(
      'vault.provider-api-key-set',
      {
        providerId: 'openrouter',
        expectedSecretRef: secretRef,
        apiKey: randomUUID(),
      },
      session
    )
  );
  // Read the paired revision, generation, and active key binding AFTER key set and BEFORE damage.
  const prior = ok(await first.call('config.read', { key }, session)) as ProviderReadWithBinding;
  expect(prior.providerKeyBinding).toEqual({
    secretRef,
    state: 'active',
    materialVersion: 1,
  });
  const expectedReadSet = await reviewStandingRemoval(first, session, key, prior);
  await first.stop();

  const referenceId = secretRef.slice('vault://'.length);
  return { dataRoot, session, key, prior, referenceId, expectedReadSet };
}

// A-VLT-2, A-VLT-7. A missing record with retained material is not an unused provider.
it('keeps the provider and its encrypted value when the reference record is missing', async () => {
  const { dataRoot, session, key, prior, referenceId, expectedReadSet } =
    await stoppedProviderWithKey();
  const material = 'SELECT * FROM vault_material WHERE reference_id = ?';
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  let beforeMaterial: unknown;
  try {
    beforeMaterial = db.prepare(material).get(referenceId);
    expect(beforeMaterial).toBeDefined();
    expect(
      db.prepare('DELETE FROM vault_references WHERE reference_id = ?').run(referenceId).changes
    ).toBe(1);
  } finally {
    db.close();
  }
  const restarted = await startCore({ dataRoot, mode: 'server' });
  const removeRequestId = randomUUID();
  const reply = await restarted.call(
    'config.apply',
    {
      requestId: removeRequestId,
      key,
      expectedReadSet,
      text: null,
      remove: true,
      expectedProviderKey: prior.providerKeyBinding,
      reason: 'Remove provider with missing Vault reference record',
    },
    session,
    removeRequestId
  );
  expect(reply.status).toBe(409);
  expect(reply.body.code).toBe('recovery_required');
  const postDamageRead = await restarted.call('config.read', { key }, session);
  expect(postDamageRead.status).toBe(409);
  expect(postDamageRead.body.code).toBe('recovery_required');
  await restarted.stop();
  const afterHead = readStoppedProviderHead(dataRoot, key);
  expect(afterHead?.revisionId).toBe(prior.currentRevisionId);
  expect(afterHead?.removed).toBe(false);
  expect(afterHead?.document).toEqual(prior.document);
  const inspection = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    expect(isDeepStrictEqual(inspection.prepare(material).get(referenceId), beforeMaterial)).toBe(
      true
    );
  } finally {
    inspection.close();
  }
}, 120_000);

// A-VLT-7, A-VLT-10. An active status cannot override an earlier ending.
it('keeps the prior ending, encrypted value and provider file when an active key records an ending', async () => {
  const { dataRoot, session, key, prior, referenceId, expectedReadSet } =
    await stoppedProviderWithKey();
  const ending = {
    ended_at: '2026-01-01T00:00:00.000Z',
    ended_by_json: JSON.stringify({ kind: 'system', id: 'core', responsibleUserId: null }),
    ended_reason: 'withdrawn',
  };
  const material = 'SELECT * FROM vault_material WHERE reference_id = ?';
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  let before: unknown;
  try {
    // Inject only the ending on a stopped copy with matching active material.
    const changed = db
      .prepare(`
      UPDATE vault_references SET ended_at = @ended_at, ended_by_json = @ended_by_json, ended_reason = @ended_reason
      WHERE reference_id = @referenceId AND status = 'active' AND ended_at IS NULL
        AND current_version = (SELECT material_version FROM vault_material WHERE reference_id = @referenceId)
    `)
      .run({ referenceId, ...ending });
    expect(changed.changes).toBe(1);
    before = db.prepare(material).get(referenceId);
    expect(before).toBeDefined();
  } finally {
    db.close();
  }

  const restarted = await startCore({ dataRoot, mode: 'server' });
  const removeRequestId = randomUUID();
  const reply = await restarted.call(
    'config.apply',
    {
      requestId: removeRequestId,
      key,
      expectedReadSet,
      text: null,
      remove: true,
      expectedProviderKey: prior.providerKeyBinding,
      reason: 'Remove provider whose active Vault reference has a prior ending',
    },
    session,
    removeRequestId
  );
  const postDamageRead = await restarted.call('config.read', { key }, session);
  await restarted.stop();
  let storedAfter: Awaited<ReturnType<typeof readVaultItem>>;
  try {
    storedAfter = await readVaultItem(dataRoot, { ownerScope: 'server' }, referenceId);
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
  const afterHead = readStoppedProviderHead(dataRoot, key);
  const inspection = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    expect.soft(reply.status).toBe(409);
    expect.soft(reply.body?.code).toBe('recovery_required');
    expect.soft(postDamageRead.status).toBe(409);
    expect.soft(postDamageRead.body?.code).toBe('recovery_required');
    expect.soft(storedAfter?.reference).toMatchObject({
      status: 'active',
      endedAt: ending.ended_at,
      endedBy: { kind: 'system', id: 'core', responsibleUserId: null },
      endedReason: ending.ended_reason,
    });
    // Compare the full encrypted row without exposing it in assertion output.
    expect
      .soft(isDeepStrictEqual(inspection.prepare(material).get(referenceId), before))
      .toBe(true);
    expect.soft(afterHead?.revisionId).toBe(prior.currentRevisionId);
    expect.soft(afterHead?.removed).toBe(false);
    expect.soft(isDeepStrictEqual(afterHead?.document, prior.document)).toBe(true);
  } finally {
    inspection.close();
  }
}, 120_000);

// A-VLT-7. The actor admitted to delete a profile also ends its key.
it('records the administrator Token and its responsible person on provider removal', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const started = await startCore({ dataRoot, mode: 'server', identified: true });
  const caller = await openOperator(started, team.administrator);
  const key = {
    scopeKind: 'server' as const,
    ownerId: 'server' as const,
    kind: 'provider' as const,
    instanceId: 'openrouter',
  };
  const initial = await readStandingConfig(started, caller, key);
  const secretRef = initial.document.credentialSource.secretRef as string;
  const referenceId = secretRef.slice('vault://'.length);
  ok(
    await started.call(
      'vault.provider-api-key-set',
      { providerId: 'openrouter', expectedSecretRef: secretRef, apiKey: randomUUID() },
      caller
    )
  );
  const beforeRemove = ok(
    await started.call('config.read', { key }, caller)
  ) as ProviderReadWithBinding;
  expect(beforeRemove.providerKeyBinding).toEqual({
    secretRef,
    state: 'active',
    materialVersion: 1,
  });
  const removeRequestId = randomUUID();
  const removed = ok(
    await started.call(
      'config.apply',
      {
        requestId: removeRequestId,
        key,
        expectedReadSet: await reviewStandingRemoval(started, caller, key, beforeRemove),
        text: null,
        remove: true,
        expectedProviderKey: beforeRemove.providerKeyBinding,
        reason: 'Remove shipped OpenRouter provider profile through administrator token',
      },
      caller,
      removeRequestId
    )
  );
  expect(removed.removed).toBe(true);
  expect(removed.externalErasure).toEqual({
    status: 'confirmed',
    referenceId,
  });
  expect((await readStandingConfig(started, caller, key)).document).toBeNull();
  await started.stop();

  let item: Awaited<ReturnType<typeof readVaultItem>>;
  try {
    item = await readVaultItem(dataRoot, { ownerScope: 'server' }, referenceId);
  } finally {
    await shutdownCoreStorageClient(dataRoot, { drain: true });
  }
  expect(item?.reference.status).toBe('revoked');
  expect(item?.reference.endedBy).toMatchObject({
    kind: 'integration',
    responsibleUserId: team.administrator.userId,
  });
  expect(item?.reference.endedBy).toEqual(item?.reference.createdBy);
  expect(item?.materialVersion).toBeNull();
  expect(item?.sealed).toBeUndefined();
}, 120_000);

// A-VLT-2, A-VLT-7. Only the account that owns the old reference can replace it.
it('lists, removes and replaces unavailable subscription credentials independently', async () => {
  const dataRoot = join(await fixtureRoot(), 'data');
  await mergeBootConfig(dataRoot, { mode: 'local' });
  await placeVaultKey(dataRoot);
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
  for (const id of ['bad', 'good', 'waiting']) {
    const base = await readStandingConfig(
      local,
      {},
      {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'subscription',
        instanceId: formatSubscriptionInstanceId(provider.subscriptionProviderId, id),
      }
    );
    await call('account-create', { ...pair(id), expectedReadSet: base.readSet });
  }
  for (const id of ['bad', 'good', 'waiting']) await signIn(id);
  await local.stop();
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  const select = `SELECT reference_id FROM vault_references WHERE subscription_account_slot_id = ?`;
  try {
    // Leave the bytes in place so each account removal must erase its own value.
    for (const id of ['bad', 'waiting']) {
      expect(
        db
          .prepare(
            `UPDATE vault_references SET status = 'unbound' WHERE subscription_account_slot_id = ?`
          )
          .run(id).changes
      ).toBe(1);
    }
  } finally {
    db.close();
  }
  const retained = (id: string) => {
    const inspect = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      return inspect
        .prepare(`SELECT 1 FROM vault_material WHERE reference_id = (${select})`)
        .get(id);
    } finally {
      inspect.close();
    }
  };
  local = await startCore({ dataRoot });
  const accounts = async () => (await call('account-list', provider)).accounts;
  const reviewed = await accounts();
  expect(reviewed).toMatchObject([
    { accountSlotId: 'bad', status: 'unavailable' },
    { accountSlotId: 'good', status: 'logged_in' },
    { accountSlotId: 'waiting', status: 'unavailable' },
  ]);
  expect((await call('account-status', pair('waiting'))).status).toBe('unavailable');
  expect(retained('bad')).toBeDefined();
  await call('account-delete', { ...pair('bad'), expectedReadSet: reviewed[0].readSet });
  expect(retained('bad')).toBeUndefined();
  expect(retained('waiting')).toBeDefined();
  expect((await call('account-logout', pair('waiting'))).status).toBe('logged_out');
  expect(retained('waiting')).toBeUndefined();
  await signIn('waiting');
  expect(await accounts()).toMatchObject([
    { accountSlotId: 'good', status: 'logged_in' },
    { accountSlotId: 'waiting', status: 'logged_in' },
  ]);
}, 120_000);

// A-VLT-2, A-VLT-7.
it('withdraws a Workspace item that has no value after a move', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const { workspaceId, administrator } = team;
  installWorkspaceMoveCopy(dataRoot, workspaceId);
  const copy = await startCore({ dataRoot, mode: 'server', identified: true });
  const { items } = ok(
    await copy.call('vault.reference-list', { workspaceId }, administrator.session)
  );
  expect(items).toContainEqual(
    expect.objectContaining({ referenceId: secrets.other, status: 'unbound' })
  );
  expect(
    ok(
      await copy.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: secrets.other },
        administrator.session
      )
    )
  ).toMatchObject({ status: 'revoked', storedValueErased: true });
}, 120_000);

/**
 * What the files of a deployment hold at one moment: of the encrypted value, of each `plain` value that
 * the test stored so far, and of the published backups.
 */
function observeValue(
  core: Core,
  workspaceId: string,
  ciphertext: Buffer,
  plain: readonly string[]
) {
  const shelf = join(core.dataRoot, 'server', 'backups', 'workspaces', workspaceId) + sep;
  const encoded = (bytes: Buffer) => [
    bytes.toString('base64').replace(/=+$/, ''),
    bytes.toString('hex'),
  ];
  const readable = [
    ...plain.flatMap((value) => [value, ...encoded(Buffer.from(value))]),
    ...encoded(ciphertext),
  ];
  const { files } = snapshotDataRoot(core);
  const paths = (found: typeof files) => found.map(({ path }) => path).sort();
  const inBackups = files.filter(({ path }) => path.startsWith(shelf));
  const holding = files.filter(({ bytes }) => bytes.includes(ciphertext));
  return {
    /** Files that show a value, or the encrypted value as text. */
    readable: paths(files.filter(({ bytes }) => readable.some((form) => bytes.includes(form)))),
    /** Files outside the backups that hold the encrypted value. */
    live: paths(holding.filter(({ path }) => !path.startsWith(shelf))),
    /** Files of the backups that hold it. */
    kept: paths(holding.filter(({ path }) => path.startsWith(shelf))),
    /** Each published backup, as its own manifest names it. */
    backups: inBackups
      .filter(({ path }) => path.endsWith(`${sep}${WORKSPACE_BACKUP_MANIFEST_FILE}`))
      .map(({ bytes }) => {
        const { backupId, purpose, createdAt } = JSON.parse(bytes.toString('utf8'));
        return { backupId, kind: purpose, createdAt };
      })
      .sort(byBackupId),
    backupFiles: inBackups
      .map(({ path, bytes }) => `${path} ${createHash('sha256').update(bytes).digest('hex')}`)
      .sort(),
  };
}

const byBackupId = (a: { backupId: string }, b: { backupId: string }) =>
  a.backupId.localeCompare(b.backupId);

// A-VLT-2, A-VLT-7, A-VLT-23.
it('withdraws restored and locked values and waits for a reader before confirming erasure', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const daysLater = daysPastMidnight();
  const start = () => startCore({ dataRoot, mode: 'server', identified: true, daysLater });
  const { administrator, owner } = team;
  let core = await start();
  const { id: workspaceId } = ok(
    await core.call('workspace.create', { name: 'Restore + lock check' }, owner.session)
  );
  const call = (operation: string, input: object = {}, caller = administrator.session) =>
    core.call(operation, { workspaceId, ...input }, caller);
  const today = new Date(core.now()).toISOString().slice(0, 10);
  // The backup of the day comes before the first value, so that no later one changes the shelf.
  await core.stop();
  core = await start();
  await dailyBackupIsMade(core, { workspaceId, administrator }, today);

  const livePath = (generation: number) =>
    workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, generation);
  const readValue = (db: Database.Database, referenceId: string) =>
    db
      .prepare('SELECT ciphertext FROM vault_material WHERE reference_id = ?')
      .pluck()
      .get(referenceId) as Buffer | undefined;
  const openLive = (generation: number) =>
    new Database(livePath(generation), { readonly: true, fileMustExist: true });
  const storedNow = (generation: number, referenceId: string) => {
    const db = openLive(generation);
    try {
      return readValue(db, referenceId);
    } finally {
      db.close();
    }
  };
  const plain: string[] = [];
  const store = async (generation: number) => {
    const material = `stored-${randomUUID()}`;
    const input = { secretKind: 'api-key', material };
    const { referenceId } = ok(await call('vault.secret-create', input)) as { referenceId: string };
    const ciphertext = storedNow(generation, referenceId);
    expect(ciphertext?.length).toBeGreaterThan(0);
    plain.push(material);
    return { referenceId, ciphertext: ciphertext! };
  };
  type Stored = Awaited<ReturnType<typeof store>>;
  /** The backups before the first withdrawal. Nothing in this test may change them after that. */
  let backupFiles: string[] | undefined;
  /**
   * Withdraws one item. The answer, the live files and the backups must agree. A look at the files
   * closes them, and that drops each lock of this process, so a reader starts after the first look.
   */
  const withdraw = async (
    { referenceId, ciphertext }: Stored,
    expected: { readonly erased: boolean },
    startReader = () => {}
  ) => {
    const before = observeValue(core, workspaceId, ciphertext, plain);
    startReader();
    const reply = ok(await call('vault.secret-revoke', { referenceId }, owner.session)) as {
      backups: { backupId: string }[];
    };
    const after = observeValue(core, workspaceId, ciphertext, plain);
    expect(reply).toMatchObject({
      status: 'revoked',
      storedValueErased: expected.erased,
      backupInventoryComplete: true,
    });
    expect(after.live.length === 0).toBe(expected.erased);
    for (const path of [...before.live, ...after.live])
      expect([livePath(2), `${livePath(2)}-wal`]).toContain(path);
    expect(storedNow(2, referenceId)).toBeUndefined();
    // A backup is not a live copy: it stays as it is, and the answer names each one.
    backupFiles ??= before.backupFiles;
    expect(before.backupFiles).toEqual(backupFiles);
    expect(after.backupFiles).toEqual(backupFiles);
    expect([...reply.backups].sort(byBackupId)).toEqual(before.backups);
    expect([...before.readable, ...after.readable]).toEqual([]);
    return before;
  };

  // A backup keeps the encrypted value, and a restore brings it back. The export leaves it out.
  const restored = await store(1);
  const backupId = allocateEntityId('wsbak');
  ok(await call('workspace.backup-capture', { backupId, purpose: 'backup' }));
  const { exportId } = ok(await call('workspace.export'));
  const exported = await storedBytes(core, exportId);
  expect(exported.includes(restored.referenceId)).toBe(true);
  for (const form of [restored.ciphertext, restored.ciphertext.toString('base64')])
    expect(exported.includes(form)).toBe(false);
  ok(await call('workspace.archive'));
  ok(
    await call(
      'workspace.backup-restore',
      await reviewedRestore(core, workspaceId, backupId, administrator.session)
    )
  );
  const first = await withdraw(restored, { erased: true });
  expect(first.live).not.toEqual([]);
  expect(first.backups.map(({ kind }) => kind).sort()).toEqual([
    'backup',
    'backup',
    'preservation',
  ]);
  // The requested backup and the one that the restore made hold the value. The daily one is older.
  const holders = first.backups.filter(
    (backup) => backup.backupId === backupId || backup.kind === 'preservation'
  );
  expect(holders).toHaveLength(2);
  expect(first.kept).toEqual(
    holders
      .map((backup) =>
        join(
          workspaceBackupDir(dataRoot, workspaceId, backup.backupId),
          PORTABLE_WORKSPACE_DB_RELATIVE_PATH
        )
      )
      .sort()
  );

  // A locked Vault can remove an encrypted value without opening it.
  const locked = await store(2);
  ok(await core.call('vault.lock', {}, administrator.session));
  const second = await withdraw(locked, { erased: true });
  expect(second.live).not.toEqual([]);
  expect(second.kept).toEqual([]);
  ok(await core.call('vault.unlock', {}, administrator.session));

  // Another reader may still have the old snapshot even when new reads cannot see it.
  const pinned = await store(2);
  const reader = openLive(2);
  try {
    const { live, kept } = await withdraw(pinned, { erased: false }, () => {
      reader.exec('BEGIN');
      expect(readValue(reader, pinned.referenceId)).toBeDefined();
    });
    expect(live).not.toEqual([]);
    expect(kept).toEqual([]);
    await core.kill();
    expect(readValue(reader, pinned.referenceId)).toBeDefined();
  } finally {
    reader.close();
  }
  core = await start();
  await dailyBackupIsMade(core, { workspaceId, administrator }, today);
  await withdraw(pinned, { erased: true });
}, 120_000);
