// openkit-test-platform: posix

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { formatSubscriptionInstanceId } from '@openkit/config-schema/provider-subscription';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { providerKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { readConfigHeadInTx } from '../config/config-spine-sql.js';
import { reviewedRestore } from '../test-support/confirmed-workspace-restore.js';
import {
  type Core,
  copyRoot,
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
  verifyServerWorkspaceBackupBundleSync,
  WORKSPACE_BACKUP_MANIFEST_FILE,
  WORKSPACE_BACKUP_SEAL_FILE,
  workspaceBackupDir,
} from '../workspace/workspace-backup-bundle.js';
import { readClosedCopy } from '../workspace/workspace-backup-files.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath, readDataRootLayoutMarker, workspaceGenerationPath } from './fs-layout.js';
import { PORTABLE_WORKSPACE_DB_RELATIVE_PATH, verifyPortableSqliteIntegrity } from './migrate.js';
import { activeWorkspaceTargets } from './workspace-target.js';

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
    { readonly: true, fileMustExist: true }
  );
  db.exec('BEGIN');
  db.prepare('SELECT ciphertext FROM vault_material').all();
  const readRows = () =>
    db.prepare('SELECT reference_id,ciphertext FROM vault_material').all() as {
      readonly reference_id: string;
      readonly ciphertext: Buffer;
    }[];
  return Object.assign(
    () => {
      db.close();
    },
    { readRows }
  );
}

type SecretPhase = 'restored' | 'locked' | 'protected';

interface DailyPhaseExpectation {
  readonly generation: 1 | 2;
  readonly retains: 'none' | SecretPhase;
}

interface TrackedSecretValue {
  readonly phase: SecretPhase;
  readonly generation: 1 | 2;
  readonly referenceId: string;
  readonly ciphertext: Buffer;
  readonly plaintext: string;
}

interface RevokeBackupReply {
  readonly backupInventoryComplete: boolean;
  readonly backups: readonly {
    readonly backupId: string;
    readonly createdAt: string;
    readonly kind: 'backup' | 'preservation' | 'asFound';
  }[];
}

interface VerifiedCopyRecord {
  readonly backupId: string;
  readonly purpose: 'backup' | 'preservation';
  readonly createdAt: string;
  readonly manifestDigest: string;
  readonly sourceGeneration: number;
  readonly databasePath: string;
  readonly databaseDigest: string;
  readonly holdsItem: boolean;
  readonly dailyDay: string | null;
}

interface ShelfSnapshot {
  readonly copies: ReadonlyMap<string, VerifiedCopyRecord>;
  readonly retainingPaths: ReadonlySet<string>;
}

const UTC_DAY_MS = 86_400_000;
const UTC_SAFE_WINDOW_MS = 300_000;
const UTC_CUTOFF_MS = UTC_DAY_MS - UTC_SAFE_WINDOW_MS;
const UTC_GUARD_OFFSET_DAYS = 1 / 256;

/**
 * Selects one fixed forward offset at case start so all launches and daily checks stay inside one
 * UTC day for the 120 s case budget plus margin: 0 before 23:55 UTC, 1/256 day (337,500 ms) from
 * 23:55 UTC inclusive.
 */
function selectStableUtcOffsetDays(nowMs: number): number {
  const msIntoDay = ((nowMs % UTC_DAY_MS) + UTC_DAY_MS) % UTC_DAY_MS;
  return msIntoDay >= UTC_CUTOFF_MS ? UTC_GUARD_OFFSET_DAYS : 0;
}

/**
 * A-VLT-7/23, A-STO-31/121. Independently enumerates the published Workspace backup directory,
 * fixes prior generation and row expectations from the known phase before inspecting each copy,
 * verifies every seal, digest, database and row count, compares the complete reply at a stable
 * publication boundary, and counts physical byte occurrences across every regular file and side
 * file using safe predicate and count diagnostics only.
 */
function createWorkspaceErasureVerifier(context: {
  readonly currentCore: () => Core;
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly deploymentId: string;
  readonly administratorUserId: string;
  readonly manualBackupId: string;
  readonly manualRequestId: string;
  readonly restoreRequestId: string;
  readonly restoreInputHash: string;
  readonly expectedDay: string;
  readonly currentUtcDay: () => string;
  readonly liveGeneration: 2;
}) {
  const {
    dataRoot,
    workspaceId,
    deploymentId,
    administratorUserId,
    manualBackupId,
    manualRequestId,
    restoreRequestId,
    expectedDay,
    currentUtcDay,
    liveGeneration,
  } = context;
  const knownSeals = new Map<
    string,
    {
      readonly purpose: 'backup' | 'preservation';
      readonly createdAt: string;
      readonly manifestDigest: string;
      readonly sourceGeneration: number;
      readonly dailyDay: string | null;
    }
  >();
  let primaryDailyId: string | null = null;
  const tracked: TrackedSecretValue[] = [];
  const shelfDir = join(dataRoot, 'server', 'backups', 'workspaces', workspaceId);
  const liveDbPath = workspaceGenerationPath(
    join(dataRoot, 'workspaces', workspaceId),
    workspaceId,
    liveGeneration
  );
  const liveWalPath = `${liveDbPath}-wal`;

  function sameCopy(a: VerifiedCopyRecord | undefined, b: VerifiedCopyRecord): boolean {
    return (
      a !== undefined &&
      a.backupId === b.backupId &&
      a.purpose === b.purpose &&
      a.createdAt === b.createdAt &&
      a.manifestDigest === b.manifestDigest &&
      a.sourceGeneration === b.sourceGeneration &&
      a.databasePath === b.databasePath &&
      a.holdsItem === b.holdsItem &&
      a.dailyDay === b.dailyDay
    );
  }

  function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    if (a.size !== b.size) return false;
    for (const value of a) if (!b.has(value)) return false;
    return true;
  }

  function readExistingLiveValues(): Map<string, Buffer> {
    expect(existsSync(liveDbPath), 'live-db-exists').toBe(true);
    const db = new Database(liveDbPath, { readonly: true, fileMustExist: true });
    try {
      const rows = db.prepare('SELECT reference_id,ciphertext FROM vault_material').all() as {
        readonly reference_id: string;
        readonly ciphertext: Buffer;
      }[];
      return new Map(rows.map((row) => [row.reference_id, row.ciphertext]));
    } finally {
      db.close();
    }
  }

  function enumeratePublishedBackupIds(): string[] {
    expect(existsSync(shelfDir), 'backup-shelf-exists').toBe(true);
    const entries = readdirSync(shelfDir, { withFileTypes: true });
    let hiddenCount = 0;
    let nonDirectoryCount = 0;
    const ids: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        hiddenCount += 1;
        continue;
      }
      if (!entry.isDirectory()) {
        nonDirectoryCount += 1;
        continue;
      }
      ids.push(entry.name);
    }
    expect(hiddenCount, 'shelf-hidden-entries').toBe(0);
    expect(nonDirectoryCount, 'shelf-non-directory-entries').toBe(0);
    return ids.sort();
  }

  function readPublishedHeader(backupId: string): {
    readonly purpose: unknown;
    readonly command: unknown;
    readonly requestId: unknown;
    readonly createdAt: unknown;
    readonly hasAsFound: boolean;
  } {
    const bundleDir = workspaceBackupDir(dataRoot, workspaceId, backupId);
    const manifestPath = join(bundleDir, WORKSPACE_BACKUP_MANIFEST_FILE);
    const sealPath = join(bundleDir, WORKSPACE_BACKUP_SEAL_FILE);
    expect(existsSync(manifestPath), 'bundle-manifest-exists').toBe(true);
    expect(existsSync(sealPath), 'bundle-seal-exists').toBe(true);
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      readonly purpose?: unknown;
      readonly request?: { readonly command?: unknown; readonly requestId?: unknown } | null;
      readonly createdAt?: unknown;
      readonly asFound?: unknown;
    };
    return {
      purpose: raw.purpose,
      command: raw.request?.command,
      requestId: raw.request?.requestId,
      createdAt: raw.createdAt,
      hasAsFound: raw.asFound !== undefined,
    };
  }

  async function inspectShelf(
    item: TrackedSecretValue,
    expectedDaily: DailyPhaseExpectation | null
  ): Promise<ShelfSnapshot> {
    expect(currentUtcDay() === expectedDay, 'single-utc-day-active').toBe(true);
    const publishedIds = enumeratePublishedBackupIds();
    const copies = new Map<string, VerifiedCopyRecord>();
    const retainingPaths = new Set<string>();
    let manualCount = 0;
    let preservationCount = 0;
    let dailyCount = 0;

    for (const backupId of publishedIds) {
      const header = readPublishedHeader(backupId);
      expect(header.hasAsFound, 'bundle-not-as-found').toBe(false);
      const prior = knownSeals.get(backupId);
      const isManual = backupId === manualBackupId;
      const isPreservation = header.purpose === 'preservation';
      const isDaily = header.command === 'workspace.backup-daily';
      expect(
        Number(isManual) + Number(isPreservation) + Number(isDaily),
        'backup-kind-unique'
      ).toBe(1);

      let expectedPurposes: readonly ('backup' | 'preservation')[];
      let expectedSourceGeneration: 1 | 2;
      let expectedHoldsItem: boolean;
      let dailyDay: string | null = null;
      let expectedRequest: {
        readonly command: string;
        readonly requestId: string;
        readonly actorId: string;
        readonly inputHash: string;
      };

      if (isManual) {
        manualCount += 1;
        expectedPurposes = ['backup'];
        expectedSourceGeneration = 1;
        expectedHoldsItem = item.phase === 'restored';
        expectedRequest = {
          command: 'workspace.backup-capture',
          requestId: manualRequestId,
          actorId: administratorUserId,
          inputHash: sha256CanonicalJson({
            workspaceId,
            backupId: manualBackupId,
            purpose: 'backup',
          }),
        };
      } else if (isPreservation) {
        preservationCount += 1;
        expectedPurposes = ['preservation'];
        expectedSourceGeneration = 1;
        expectedHoldsItem = item.phase === 'restored';
        expectedRequest = {
          command: 'workspace.backup-restore',
          requestId: restoreRequestId,
          actorId: administratorUserId,
          inputHash: context.restoreInputHash,
        };
      } else {
        const day = typeof header.requestId === 'string' ? header.requestId : '';
        expect(day === expectedDay, 'daily-request-day-exact').toBe(true);
        expect(
          typeof header.createdAt === 'string' && header.createdAt.slice(0, 10) === expectedDay,
          'daily-created-at-day-exact'
        ).toBe(true);
        expect(expectedDaily !== null, 'expected-daily-present').toBe(true);
        if (primaryDailyId === null) {
          primaryDailyId = backupId;
        }
        expect(backupId === primaryDailyId, 'primary-daily-id-stable').toBe(true);
        dailyCount += 1;
        dailyDay = expectedDay;
        expectedPurposes = ['backup'];
        expectedSourceGeneration = expectedDaily!.generation;
        expectedHoldsItem = expectedDaily!.retains === item.phase;
        expectedRequest = {
          command: 'workspace.backup-daily',
          requestId: expectedDay,
          actorId: 'daily-backup',
          inputHash: sha256CanonicalJson({ workspaceId, day: expectedDay }),
        };
      }

      // Generation 1 copies can never hold a generation 2 item.
      if (expectedSourceGeneration === 1) {
        expect(item.generation === 1 || !expectedHoldsItem, 'gen1-cannot-hold-gen2').toBe(true);
      }

      const { manifest, bundleDir, manifestDigest } = verifyServerWorkspaceBackupBundleSync({
        bundleDir: workspaceBackupDir(dataRoot, workspaceId, backupId),
        expectedWorkspaceId: workspaceId,
        expectedBackupId: backupId,
        expectedDeploymentId: deploymentId,
        expectedSourceGeneration,
        expectedPurposes,
        expectedRequest,
        expectedManifestDigest: prior?.manifestDigest,
        verifySqlite: verifyPortableSqliteIntegrity,
      });
      expect(manifest.sourceGeneration, 'verified-source-generation').toBe(
        expectedSourceGeneration
      );
      expect(
        manifest.purpose === 'backup' || manifest.purpose === 'preservation',
        'verified-purpose'
      ).toBe(true);
      if (prior) {
        const unchanged =
          manifest.purpose === prior.purpose &&
          manifest.createdAt === prior.createdAt &&
          manifestDigest === prior.manifestDigest &&
          manifest.sourceGeneration === prior.sourceGeneration &&
          dailyDay === prior.dailyDay;
        expect(unchanged, 'verified-seal-unchanged').toBe(true);
      } else {
        knownSeals.set(backupId, {
          purpose: manifest.purpose as 'backup' | 'preservation',
          createdAt: manifest.createdAt,
          manifestDigest,
          sourceGeneration: manifest.sourceGeneration,
          dailyDay,
        });
      }

      const databasePath = join(bundleDir, PORTABLE_WORKSPACE_DB_RELATIVE_PATH);
      await readClosedCopy(
        {
          workspaceId,
          root: bundleDir,
          databasePath,
          files: manifest.inventory.map((file) => file.path),
        },
        async (copy) => {
          type Row = { readonly reference_id: string; readonly ciphertext: Uint8Array };
          const matching = [...copy.rows<Row>('vault_material')].filter(
            (row) => row.reference_id === item.referenceId
          );
          expect(matching.length, 'backup-row-count').toBe(expectedHoldsItem ? 1 : 0);
          if (expectedHoldsItem) {
            expect(
              Buffer.from(matching[0]!.ciphertext).equals(item.ciphertext),
              'backup-row-ciphertext-exact'
            ).toBe(true);
          }
        }
      );
      if (expectedHoldsItem) retainingPaths.add(databasePath);
      const database = manifest.inventory.find(
        (file) => file.path === PORTABLE_WORKSPACE_DB_RELATIVE_PATH
      );
      if (!database) throw new Error('Missing verified backup database.');
      copies.set(backupId, {
        databaseDigest: database.sha256,
        backupId,
        purpose: manifest.purpose as 'backup' | 'preservation',
        createdAt: manifest.createdAt,
        manifestDigest,
        sourceGeneration: manifest.sourceGeneration,
        databasePath,
        holdsItem: expectedHoldsItem,
        dailyDay,
      });
    }

    expect(manualCount, 'manual-backup-count').toBe(1);
    expect(preservationCount, 'preservation-backup-count').toBe(1);
    expect(dailyCount, 'primary-daily-count').toBe(expectedDaily ? 1 : 0);
    return { copies, retainingPaths };
  }

  function scanRoot(
    item: TrackedSecretValue,
    shelf: ShelfSnapshot,
    expectLiveMatch: boolean
  ): void {
    const allowedRetainingPaths = shelf.retainingPaths;
    const encodedCiphertext = item.ciphertext.toString('base64');
    const forbiddenPlainNeedles = tracked.flatMap(({ plaintext }) => [
      plaintext,
      Buffer.from(plaintext).toString('base64'),
      Buffer.from(plaintext).toString('base64').replace(/=+$/, ''),
      Buffer.from(plaintext).toString('hex'),
    ]);
    let plaintextHits = 0;
    let encodedCiphertextHits = 0;
    let retainingExactHits = 0;
    let retainingWrongCountHits = 0;
    let liveMatches = 0;
    let unexpectedCiphertextFiles = 0;

    for (const { path: filePath, bytes: data } of snapshotDataRoot(context.currentCore()).files) {
      if (forbiddenPlainNeedles.some((needle) => data.includes(needle))) {
        plaintextHits += 1;
      }
      if (data.includes(encodedCiphertext)) {
        encodedCiphertextHits += 1;
      }

      let occurrences = 0;
      for (
        let offset = data.indexOf(item.ciphertext);
        offset >= 0;
        offset = data.indexOf(item.ciphertext, offset + 1)
      ) {
        occurrences += 1;
      }

      if (allowedRetainingPaths.has(filePath)) {
        const copy = [...shelf.copies.values()].find((entry) => entry.databasePath === filePath);
        const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`;
        expect(digest === copy?.databaseDigest, 'retaining-db-verified-bytes').toBe(true);
        if (occurrences === 1) retainingExactHits += 1;
        else retainingWrongCountHits += 1;
      } else if (filePath === liveDbPath || filePath === liveWalPath) {
        liveMatches += occurrences;
      } else if (occurrences > 0) {
        unexpectedCiphertextFiles += 1;
      }
    }

    expect(plaintextHits, 'plaintext-or-encoded-hits').toBe(0);
    expect(encodedCiphertextHits, 'encoded-ciphertext-hits').toBe(0);
    expect(retainingWrongCountHits, 'retaining-db-wrong-multiplicity').toBe(0);
    expect(retainingExactHits, 'retaining-db-exact-single-hit').toBe(allowedRetainingPaths.size);
    expect(unexpectedCiphertextFiles, 'unexpected-ciphertext-files').toBe(0);
    expect(liveMatches > 0, 'live-db-or-wal-presence').toBe(expectLiveMatch);
  }

  function assertReplyMatchesShelf(reply: RevokeBackupReply, shelf: ShelfSnapshot): void {
    expect(reply.backupInventoryComplete, 'reply-inventory-complete').toBe(true);
    expect(reply.backups.length, 'reply-backup-count').toBe(shelf.copies.size);
    const seen = new Set<string>();
    let duplicateIds = 0;
    let matchedEntries = 0;
    for (const reported of reply.backups) {
      if (seen.has(reported.backupId)) {
        duplicateIds += 1;
        continue;
      }
      seen.add(reported.backupId);
      const actual = shelf.copies.get(reported.backupId);
      if (
        actual !== undefined &&
        reported.kind === actual.purpose &&
        reported.createdAt === actual.createdAt
      ) {
        matchedEntries += 1;
      }
    }
    expect(duplicateIds, 'reply-duplicate-ids').toBe(0);
    expect(matchedEntries, 'reply-matched-entries').toBe(shelf.copies.size);
  }

  return {
    async beforeWithdrawal(
      item: TrackedSecretValue,
      expectedDaily: DailyPhaseExpectation | null
    ): Promise<ShelfSnapshot> {
      tracked.push(item);
      const snapshot = await inspectShelf(item, expectedDaily);
      const liveValue = readExistingLiveValues().get(item.referenceId);
      expect(liveValue?.equals(item.ciphertext) ?? false, 'live-row-present-before').toBe(true);
      scanRoot(item, snapshot, true);
      return snapshot;
    },

    async verifyPostRestartBeforeRepeat(
      item: TrackedSecretValue,
      beforeFirstWithdrawal: ShelfSnapshot,
      expectedDaily: DailyPhaseExpectation | null
    ): Promise<ShelfSnapshot> {
      const snapshot = await inspectShelf(item, expectedDaily);
      expect(snapshot.copies.size, 'post-restart-copy-count').toBe(
        beforeFirstWithdrawal.copies.size
      );
      let unchangedPrior = 0;
      for (const [id, prior] of beforeFirstWithdrawal.copies) {
        if (sameCopy(snapshot.copies.get(id), prior)) unchangedPrior += 1;
      }
      expect(unchangedPrior, 'post-restart-prior-copies-unchanged').toBe(
        beforeFirstWithdrawal.copies.size
      );
      expect(
        sameSet(snapshot.retainingPaths, beforeFirstWithdrawal.retainingPaths),
        'post-restart-retaining-set-unchanged'
      ).toBe(true);
      return snapshot;
    },

    async afterWithdrawal(
      item: TrackedSecretValue,
      expectedShelf: ShelfSnapshot,
      reply: RevokeBackupReply,
      phase: 'pinned' | 'erased',
      expectedDaily: DailyPhaseExpectation | null
    ): Promise<void> {
      const current = await inspectShelf(item, expectedDaily);
      expect(current.copies.size, 'shelf-copy-count-stable').toBe(expectedShelf.copies.size);
      let unchanged = 0;
      for (const [id, prior] of expectedShelf.copies) {
        if (sameCopy(current.copies.get(id), prior)) unchanged += 1;
      }
      expect(unchanged, 'shelf-copies-unchanged').toBe(expectedShelf.copies.size);
      expect(
        sameSet(current.retainingPaths, expectedShelf.retainingPaths),
        'retaining-set-stable'
      ).toBe(true);
      assertReplyMatchesShelf(reply, current);
      expect(readExistingLiveValues().has(item.referenceId), 'live-row-absent-after').toBe(false);
      scanRoot(item, expectedShelf, phase === 'pinned');
    },
  };
}

// A-VLT-2 and A-VLT-7. A live reader keeps the previous snapshot through a withdrawal.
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

it('withdraws restored and locked values and waits for a reader before confirming erasure', async () => {
  const dataRoot = await copyRoot(team.dataRoot);
  const daysLater = selectStableUtcOffsetDays(Date.now());
  const shiftMs = daysLater * UTC_DAY_MS;
  const currentUtcDay = () => new Date(Date.now() + shiftMs).toISOString().slice(0, 10);
  const expectedDay = currentUtcDay();
  const startCaseCore = () =>
    startCore({
      dataRoot,
      mode: 'server',
      identified: true,
      ...(daysLater > 0 ? { daysLater } : {}),
    });
  let core = await startCaseCore();
  const { administrator, owner } = team;
  const createdWs = ok(
    await core.call('workspace.create', { name: 'Restore + lock check' }, owner.session)
  );
  const workspaceId = (createdWs.workspaceId ?? createdWs.id) as string;
  const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;

  // Establish a decisive observed daily publication boundary for every active owner, including the
  // target Workspace, before the first secret is created (no sleep or erasure polling).
  await core.stop();
  const activeOwners = (
    await activeWorkspaceTargets(dataRoot).finally(() => shutdownCoreStorageClient(dataRoot))
  ).map(({ dbKey }) => dbKey.slice('workspace:'.length));
  expect(activeOwners.includes(workspaceId), 'target-workspace-active').toBe(true);
  core = await startCaseCore();
  for (const activeId of activeOwners) {
    await dailyBackupIsMade(core, { workspaceId: activeId, administrator }, expectedDay);
  }
  const initialDailyExpectation: DailyPhaseExpectation = { generation: 1, retains: 'none' };

  // A backup keeps the encrypted value. The export leaves it out.
  const restorePlain = `unbound-${randomUUID()}`;
  const restoreSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: restorePlain },
      administrator.session
    )
  ) as { referenceId: string };
  const original = storedWorkspaceValues(dataRoot, workspaceId).get(restoreSecret.referenceId)!;
  expect(original).toBeDefined();
  const backupId = allocateEntityId('wsbak');
  const captureRequestId = randomUUID();
  ok(
    await core.call(
      'workspace.backup-capture',
      { workspaceId, backupId, purpose: 'backup' },
      administrator.session,
      captureRequestId
    )
  );
  const { exportId } = ok(
    await core.call('workspace.export', { workspaceId }, administrator.session)
  );
  expect((await storedBytes(core, backupId)).includes(original)).toBe(true);
  {
    const copy = await storedBytes(core, exportId);
    expect(copy.includes(restoreSecret.referenceId)).toBe(true);
    expect(copy.includes(original)).toBe(false);
    expect(copy.includes(original.toString('base64'))).toBe(false);
  }
  ok(await core.call('workspace.archive', { workspaceId }, administrator.session));
  const restoreRequestId = randomUUID();
  const restore = await reviewedRestore(core, workspaceId, backupId, administrator.session);
  ok(
    await core.call(
      'workspace.backup-restore',
      { ...restore, requestId: restoreRequestId },
      administrator.session,
      restoreRequestId
    )
  );
  const refsAfterRestore = ok(
    await core.call('vault.reference-list', { workspaceId }, owner.session)
  ).items as { referenceId: string; status: string }[];
  expect(
    refsAfterRestore.find((item) => item.referenceId === restoreSecret.referenceId)?.status
  ).toBe('active');

  const verifier = createWorkspaceErasureVerifier({
    currentCore: () => core,
    dataRoot,
    workspaceId,
    deploymentId,
    administratorUserId: administrator.userId,
    manualBackupId: backupId,
    manualRequestId: captureRequestId,
    restoreInputHash: sha256CanonicalJson({ ...restore, acknowledgeLostSafety: true }),
    restoreRequestId,
    expectedDay,
    currentUtcDay,
    liveGeneration: 2,
  });

  const restoredItem: TrackedSecretValue = {
    phase: 'restored',
    generation: 1,
    referenceId: restoreSecret.referenceId,
    ciphertext: original,
    plaintext: restorePlain,
  };
  const beforeRestored = await verifier.beforeWithdrawal(restoredItem, initialDailyExpectation);
  const revokedRestored = ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: restoreSecret.referenceId },
      owner.session
    )
  ) as RevokeBackupReply & { readonly status: string; readonly storedValueErased: boolean };
  expect(revokedRestored).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
  });
  expect(revokedRestored.backupInventoryComplete).toBe(true);
  expect(revokedRestored.backups).toContainEqual(
    expect.objectContaining({ backupId, kind: 'backup' })
  );
  await verifier.afterWithdrawal(
    restoredItem,
    beforeRestored,
    revokedRestored,
    'erased',
    initialDailyExpectation
  );
  expect((await storedBytes(core, backupId)).includes(original)).toBe(true);

  // A locked Vault can remove an encrypted value without opening it.
  const lockedPlain = `locked-${randomUUID()}`;
  const lockedSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: lockedPlain },
      administrator.session
    )
  ) as { referenceId: string };
  const bytes = storedWorkspaceValues(dataRoot, workspaceId, 2).get(lockedSecret.referenceId)!;
  expect(bytes).toBeDefined();
  ok(await core.call('vault.lock', {}, administrator.session));
  const lockedItem: TrackedSecretValue = {
    phase: 'locked',
    generation: 2,
    referenceId: lockedSecret.referenceId,
    ciphertext: bytes,
    plaintext: lockedPlain,
  };
  const beforeLocked = await verifier.beforeWithdrawal(lockedItem, initialDailyExpectation);
  const revokedLocked = ok(
    await core.call(
      'vault.secret-revoke',
      { workspaceId, referenceId: lockedSecret.referenceId },
      administrator.session
    )
  ) as RevokeBackupReply & { readonly status: string; readonly storedValueErased: boolean };
  expect(revokedLocked).toMatchObject({
    status: 'revoked',
    storedValueErased: true,
  });
  await verifier.afterWithdrawal(
    lockedItem,
    beforeLocked,
    revokedLocked,
    'erased',
    initialDailyExpectation
  );
  ok(await core.call('vault.unlock', {}, administrator.session));

  // Another reader may still have the old snapshot even when new reads cannot see it.
  const protectedPlain = `unremovable-${randomUUID()}`;
  const protectedSecret = ok(
    await core.call(
      'vault.secret-create',
      { workspaceId, secretKind: 'api-key', material: protectedPlain },
      administrator.session
    )
  ) as { referenceId: string };
  const previous = storedWorkspaceValues(dataRoot, workspaceId, 2).get(
    protectedSecret.referenceId
  )!;
  expect(previous).toBeDefined();
  const protectedItem: TrackedSecretValue = {
    phase: 'protected',
    generation: 2,
    referenceId: protectedSecret.referenceId,
    ciphertext: previous,
    plaintext: protectedPlain,
  };
  const beforeProtected = await verifier.beforeWithdrawal(protectedItem, initialDailyExpectation);
  const release = holdWorkspaceValues(dataRoot, workspaceId, 2);
  const withdraw = async () =>
    ok(
      await core.call(
        'vault.secret-revoke',
        { workspaceId, referenceId: protectedSecret.referenceId },
        administrator.session
      )
    ) as RevokeBackupReply & { readonly status: string; readonly storedValueErased: boolean };
  try {
    const initial = await withdraw();
    expect(initial).toMatchObject({ status: 'revoked', storedValueErased: false });
    expect(
      release
        .readRows()
        .some(
          (row) =>
            row.reference_id === protectedSecret.referenceId && row.ciphertext.equals(previous)
        ),
      'pinned-reader-sees-old-row-after-first-withdraw'
    ).toBe(true);
    await verifier.afterWithdrawal(
      protectedItem,
      beforeProtected,
      initial,
      'pinned',
      initialDailyExpectation
    );
    expect((await storedBytes(core)).includes(previous)).toBe(true);
    await core.kill();
    expect(
      release
        .readRows()
        .some(
          (row) =>
            row.reference_id === protectedSecret.referenceId && row.ciphertext.equals(previous)
        ),
      'pinned-reader-sees-old-row-after-kill'
    ).toBe(true);
  } finally {
    release();
  }
  expect(currentUtcDay() === expectedDay, 'single-utc-day-at-restart').toBe(true);
  core = await startCaseCore();
  await dailyBackupIsMade(core, { workspaceId, administrator }, expectedDay);
  const beforeRepeat = await verifier.verifyPostRestartBeforeRepeat(
    protectedItem,
    beforeProtected,
    initialDailyExpectation
  );
  const repeated = await withdraw();
  expect(repeated).toMatchObject({ status: 'revoked', storedValueErased: true });
  await verifier.afterWithdrawal(
    protectedItem,
    beforeRepeat,
    repeated,
    'erased',
    initialDailyExpectation
  );
  expect(currentUtcDay() === expectedDay, 'single-utc-day-at-end').toBe(true);
}, 120_000);
