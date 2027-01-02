// openkit-test-platform: posix

import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { formatSubscriptionInstanceId } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { subscriptionKindDescriptor } from '../config/config-kind-descriptors.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { SubscriptionAccountStore } from '../llm/provider-subscription-account-store.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import {
  readSubscriptionAccountObservationInTx,
  upsertSubscriptionAccountObservationInTx,
} from '../llm/provider-subscription-observations.js';
import { upsertSubscriptionObservationOffMain } from '../llm/provider-subscription-sql.js';
import { readSubscriptionBase } from '../test-support/runtime-config.js';
import {
  advanceVaultReferenceOffMain,
  createVaultReferenceOffMain,
} from '../vault/vault-storage.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { wholeVaultRestore } from '../workspace/data-root-restore-vault.js';
import { shutdownCoreStorageClient } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { snapshotSqliteToPortableCopy } from './migrate.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

// S2 §§4.7, 5.4, 5.5; A-STO-43; A-VLT-1; A-VLT-2.
// Proves converted SQLite observations + standing config + active Vault pair + atomic rollback + whole restore without account.json.

let fixture: StorageFixture;
let state: ReturnType<typeof createVaultUnlockState>;
const masterKey = randomBytes(32);
const actor = { kind: 'user', id: allocateEntityId('usr') } as const;
const extraDirs: string[] = [];

function wrapDbSql(db: Database.Database): ConfigSqlHandle {
  return {
    get: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
      db.prepare(query).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(query: string, ...params: unknown[]) =>
      db.prepare(query).all(...params) as T[],
    run: (query: string, ...params: unknown[]) => ({
      changes: db.prepare(query).run(...params).changes,
    }),
  };
}

function openCoreSql(dataRoot: string): { db: Database.Database; sql: ConfigSqlHandle } {
  const db = new Database(coreDbPath(dataRoot), { fileMustExist: true });
  return { db, sql: wrapDbSql(db) };
}

function countStandingSubscriptionRevisions(
  dataRoot: string,
  pair: { readonly subscriptionProviderId: 'openai-codex' | 'xai'; readonly accountSlotId: string }
): number {
  const db = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const instanceId = formatSubscriptionInstanceId(
      pair.subscriptionProviderId,
      pair.accountSlotId
    );
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM config_revisions
         WHERE scope_kind = 'server' AND owner_id = 'server' AND kind = 'subscription' AND instance_id = ?`
      )
      .get(instanceId) as { readonly c: number };
    return row.c;
  } finally {
    db.close();
  }
}

function makeManager(dataRoot: string, unlockState: ReturnType<typeof createVaultUnlockState>) {
  return new ProviderSubscriptionAccountManager({
    coreDb: { dataRoot },
    vaultBackend: () => unlockState.backend(),
    onReferenceRevoked: async () => {},
  });
}

function syntheticOAuth(token: string, accountSlotId: string) {
  return {
    type: 'oauth' as const,
    access: `synthetic-access-${token}`,
    refresh: `synthetic-refresh-${token}`,
    expires: Date.now() + 3_600_000,
    accountId: accountSlotId,
  };
}

beforeEach(async () => {
  fixture = createStorageFixture([actor.id]);
  seedFixtureUsers(fixture);
  initializeFixturePolicy(fixture);
  state = createVaultUnlockState(fixture);
  await state.unlock({ masterKey });
});

afterEach(async () => {
  state.lock();
  await fixture.close();
  for (const dir of extraDirs.splice(0)) {
    await shutdownCoreStorageClient(dir).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('S2 subscription runtime on C SQLite observations, standing config, and active Vault pairs', () => {
  it('reads converted SQLite observations and standing settings through ProviderSubscriptionAccountManager with zero account.json files', async () => {
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'converted' };
    const { dataRoot } = fixture;

    // Simulate a stopped a1->S2 converted root: observation in provider_subscription_accounts,
    // standing preferences in subscription/<pair>, active Vault pair in vault_references, zero account.json.
    const sql = wrapDbSql(fixture.core);
    upsertSubscriptionAccountObservationInTx(sql, {
      pair,
      createdAt: '2026-12-20T00:00:00.000Z',
      nowIso: '2026-12-27T12:00:00.000Z',
      status: 'logged_in',
      accountLabel: 'converted@example.invalid',
      planLabel: 'team',
    });
    initializeConfigRevisionInTx(sql, subscriptionKindDescriptor, {
      key: {
        scopeKind: 'server',
        ownerId: 'server',
        kind: 'subscription',
        instanceId: formatSubscriptionInstanceId(pair.subscriptionProviderId, pair.accountSlotId),
      },
      origin: 'admitted-import',
      document: {
        schemaVersion: 1,
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        displayName: 'Converted Codex Team',
        codexAutoUseWeeklyReset: false,
        codexAutoUseExpiringReset: true,
        codexUseCredits: true,
      },
      auditEventId: allocateEntityId('aud'),
      publishedAt: '2026-12-27T12:00:00.000Z',
      targetGeneration: 'server',
      reason: 'Synthetic converted root fixture',
    });

    // Bind active Vault credential for the exact pair (without touching any file on disk).
    const referenceId = allocateEntityId('vault');
    await state.backend().store(
      {
        referenceId,
        metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
        material: Buffer.from(JSON.stringify(syntheticOAuth('converted', pair.accountSlotId))),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          actor,
          ownerScope: 'server',
          referenceId,
          displayName: 'Provider subscription credential',
          secretKind: 'provider-subscription-oauth',
          sealed,
          subscriptionObservation: {
            pair,
            status: 'logged_in',
            nowIso: '2026-12-27T12:01:00.000Z',
            accountLabel: 'converted@example.invalid',
            planLabel: 'team',
          },
        });
        return created.reference;
      }
    );

    expect(existsSync(join(dataRoot, 'server', 'files', 'provider-subscriptions'))).toBe(false);

    const manager = makeManager(dataRoot, state);
    await manager.load();
    expect(manager.gatewayUnavailableReason(pair)).toBeNull();

    const listed = await manager.listAccounts('openai-codex');
    expect(listed).toEqual([
      expect.objectContaining({
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'converted',
        displayName: 'Converted Codex Team',
        codexAutoUseWeeklyReset: false,
        codexAutoUseExpiringReset: true,
        codexUseCredits: true,
        accountLabel: 'converted@example.invalid',
        planLabel: 'team',
        status: 'logged_in',
        createdAt: '2026-12-20T00:00:00.000Z',
      }),
    ]);

    const handle = await manager.getPairHandle(pair);
    const cred = await handle.credentials.read('openai-codex');
    expect(cred).toMatchObject({ type: 'oauth', access: 'synthetic-access-converted' });
    expect(existsSync(join(dataRoot, 'server', 'files', 'provider-subscriptions'))).toBe(false);
  });

  it('keeps standing edits in config_revisions while refresh, sign-in, status, and sign-out mint zero standing revisions', async () => {
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'primary' };
    const { dataRoot } = fixture;
    const manager = makeManager(dataRoot, state);

    const initial = await manager.createAccount({
      ...pair,
      expectedReadSet: await readSubscriptionBase(dataRoot, pair),
      displayName: 'Initial Name',
    });
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(1);

    const renamed = await manager.updateAccount(pair, {
      expectedReadSet: initial.readSet,
      displayName: 'Renamed Team',
    });
    expect(renamed.displayName).toBe('Renamed Team');
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(2);

    const codexUpdated = await manager.updateCodexSettings(
      pair,
      {
        codexAutoUseWeeklyReset: false,
        codexUseCredits: true,
      },
      renamed.readSet
    );
    expect(codexUpdated).toMatchObject({
      displayName: 'Renamed Team',
      codexAutoUseWeeklyReset: false,
      codexAutoUseExpiringReset: true,
      codexUseCredits: true,
    });
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(3);

    // Sign in + refresh (rotate) + status + sign-out must mint ZERO standing config_revisions.
    const handle = await manager.getPairHandle(pair);
    await handle.credentials.modify('openai-codex', async () => syntheticOAuth('v1', 'primary'));
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(3);
    expect((await manager.getStatus(pair)).status).toBe('logged_in');
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(3);

    await handle.credentials.modify('openai-codex', async (current) => {
      expect(current).toMatchObject({ access: 'synthetic-access-v1' });
      return syntheticOAuth('v2', 'primary');
    });
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(3);
    expect(await handle.credentials.read('openai-codex')).toMatchObject({
      access: 'synthetic-access-v2',
    });

    const loggedOut = await manager.logout(pair);
    expect(loggedOut.status).toBe('logged_out');
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(3);
    expect(await handle.credentials.read('openai-codex')).toBeUndefined();
    expect(manager.gatewayUnavailableReason(pair)).toBe('subscription_account_logged_out');

    // Error observation updates provider_subscription_accounts with zero standing revisions,
    // and enforces the message CHECK rule on error/unavailable vs logged_out/logged_in.
    await expect(
      upsertSubscriptionObservationOffMain(dataRoot, {
        ...pair,
        nowIso: new Date().toISOString(),
        status: 'error',
      })
    ).rejects.toThrow();

    await expect(
      upsertSubscriptionObservationOffMain(dataRoot, {
        ...pair,
        nowIso: new Date().toISOString(),
        status: 'logged_out',
        message: 'stray message',
      })
    ).rejects.toThrow();

    const errored = await upsertSubscriptionObservationOffMain(dataRoot, {
      ...pair,
      nowIso: new Date().toISOString(),
      status: 'error',
      message: 'Synthetic refresh failure.',
    });
    expect(errored.status).toBe('error');
    expect(errored.message).toBe('Synthetic refresh failure.');
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(3);

    // Delete tombstones standing config and allows clean recreation after removal.
    await manager.deleteAccount(pair, codexUpdated.readSet);
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(4);
    const recreated = await manager.createAccount({
      ...pair,
      expectedReadSet: await readSubscriptionBase(dataRoot, pair),
      displayName: 'Recreated',
    });
    expect(recreated.displayName).toBe('Recreated');
    expect(countStandingSubscriptionRevisions(dataRoot, pair)).toBe(5);
    expect(existsSync(join(dataRoot, 'server', 'files', 'provider-subscriptions'))).toBe(false);
  });

  it('enforces active pair uniqueness in C tx, ignores revoked history, refuses missing observations, and rolls back both writes on failure', async () => {
    const pair = { subscriptionProviderId: 'xai' as const, accountSlotId: 'main' };
    const { dataRoot } = fixture;
    const manager = makeManager(dataRoot, state);
    await manager.createAccount({
      ...pair,
      expectedReadSet: await readSubscriptionBase(dataRoot, pair),
    });
    await manager.importXaiLogin('main', syntheticOAuth('first', 'main'));

    // 1. Active pair uniqueness inside serialized C tx refuses a second active Vault reference.
    const competingId = allocateEntityId('vault');
    await expect(
      state.backend().store(
        {
          referenceId: competingId,
          metadata: { ownerScope: 'server', providerSubscriptionAccount: pair },
          material: Buffer.from(JSON.stringify(syntheticOAuth('competing', 'main'))),
        },
        async (_version, sealed) => {
          const created = await createVaultReferenceOffMain(dataRoot, {
            actor,
            ownerScope: 'server',
            referenceId: competingId,
            displayName: 'Provider subscription credential',
            secretKind: 'provider-subscription-oauth',
            sealed,
          });
          return created.reference;
        }
      )
    ).rejects.toThrow();

    // 2. Atomic rollback of BOTH Vault advance and observation on invalid observation status/message.
    const store = new SubscriptionAccountStore(dataRoot);
    const [bindingBefore] = await store.readAllWithBindings('xai');
    const liveRefId = bindingBefore!.activeVaultReferenceId!;
    expect(liveRefId).toBeTruthy();

    await expect(
      state.backend().rotate(
        {
          reference: {
            referenceId: liveRefId,
            ownerScope: 'server',
            workspaceId: null,
            userId: null,
            displayName: 'Provider subscription credential',
            secretKind: 'provider-subscription-oauth',
            status: 'active',
            currentVersion: 1,
            createdAt: bindingBefore!.record.createdAt,
            updatedAt: bindingBefore!.record.updatedAt,
            endedAt: null,
            createdBy: actor,
          },
          material: Buffer.from(JSON.stringify(syntheticOAuth('rolled-back', 'main'))),
        },
        (currentVersion, sealed) =>
          advanceVaultReferenceOffMain(dataRoot, {
            sealed,
            currentVersion,
            expectedWriterGeneration: 0,
            referenceId: liveRefId,
            subscriptionObservation: {
              pair,
              status: 'error',
              nowIso: new Date().toISOString(),
              // Missing required message -> must roll back Vault advance too!
            },
          })
      )
    ).rejects.toThrow();

    // Verify neither vault_references.current_version nor provider_subscription_accounts advanced.
    const checkDb = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const refRow = checkDb
        .prepare(`SELECT current_version, status FROM vault_references WHERE reference_id = ?`)
        .get(liveRefId) as { readonly current_version: number; readonly status: string };
      expect(refRow).toEqual({ current_version: 1, status: 'active' });
      const obsRow = checkDb
        .prepare(
          `SELECT status, message FROM provider_subscription_accounts WHERE slot_id = 'main'`
        )
        .get() as { readonly status: string; readonly message: string | null };
      expect(obsRow).toEqual({ status: 'logged_in', message: null });
    } finally {
      checkDb.close();
    }

    // 3. Missing observation row refuses access even if an active Vault reference exists (isolated on openai-codex so step 4 xai listAccounts fails solely on the duplicate xai slot).
    const orphanPair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'orphan' };
    const orphanRefId = allocateEntityId('vault');
    await expect(
      state.backend().store(
        {
          referenceId: orphanRefId,
          metadata: { ownerScope: 'server', providerSubscriptionAccount: orphanPair },
          material: Buffer.from(JSON.stringify(syntheticOAuth('orphan', 'orphan'))),
        },
        async (_version, sealed) => {
          const created = await createVaultReferenceOffMain(dataRoot, {
            actor,
            ownerScope: 'server',
            referenceId: orphanRefId,
            displayName: 'Provider subscription credential',
            secretKind: 'provider-subscription-oauth',
            sealed,
            subscriptionObservation: {
              pair: orphanPair,
              status: 'logged_in',
              nowIso: new Date().toISOString(),
            },
          });
          return created.reference;
        }
      )
    ).rejects.toThrow();

    // Also verify missing observation with a direct active vault_references row fails closed on read.
    await state.backend().store(
      {
        referenceId: orphanRefId,
        metadata: { ownerScope: 'server', providerSubscriptionAccount: orphanPair },
        material: Buffer.from(JSON.stringify(syntheticOAuth('orphan', 'orphan'))),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          actor,
          ownerScope: 'server',
          referenceId: orphanRefId,
          displayName: 'Provider subscription credential',
          secretKind: 'provider-subscription-oauth',
          sealed,
        });
        return created.reference;
      }
    );
    await manager.load();
    expect(manager.gatewayUnavailableReason(orphanPair)).toBe(
      'subscription_account_integrity_unavailable'
    );
    await expect(manager.getStatus(orphanPair)).rejects.toThrow(
      /Provider subscription persistence failed/
    );

    // 4. Revoked historical reference never recreates or selects a credential, and duplicate active
    //    rows for one pair fail closed on readiness, status, and list.
    await manager.logout(pair);
    expect((await manager.getStatus(pair)).status).toBe('logged_out');
    expect(manager.gatewayUnavailableReason(pair)).toBe('subscription_account_logged_out');
    const handle = await manager.getPairHandle(pair);
    expect(await handle.credentials.read('xai')).toBeUndefined();

    // Inject two competing active vault_references rows (with real material) for `pair` to verify
    // fail-closed behavior across readiness, status, and list after restart.
    await manager.importXaiLogin('main', syntheticOAuth('conflict-a', 'main'));
    const otherPair = { subscriptionProviderId: 'xai' as const, accountSlotId: 'conflict-b' };
    await manager.createAccount({
      ...otherPair,
      expectedReadSet: await readSubscriptionBase(dataRoot, otherPair),
    });
    await manager.importXaiLogin('conflict-b', syntheticOAuth('conflict-b', 'conflict-b'));
    fixture.core
      .prepare(
        `UPDATE vault_references
         SET subscription_account_slot_id = 'main'
         WHERE subscription_provider_id = 'xai' AND subscription_account_slot_id = 'conflict-b'`
      )
      .run();
    const reopenedState = createVaultUnlockState(fixture);
    await reopenedState.unlock({ masterKey });
    try {
      const reopenedManager = makeManager(dataRoot, reopenedState);
      await reopenedManager.load();
      expect(reopenedManager.gatewayUnavailableReason(pair)).toBe(
        'subscription_account_integrity_unavailable'
      );
      await expect(reopenedManager.getStatus(pair)).rejects.toThrow(
        /Provider subscription persistence failed/
      );
      await expect(reopenedManager.listAccounts('xai')).rejects.toThrow(
        /Provider subscription persistence failed/
      );
    } finally {
      reopenedState.lock();
    }
  });

  it('preserves active paired Vault credentials on whole restore without account.json while ending orphaned or post-backup credentials', async () => {
    const { dataRoot } = fixture;
    const manager = makeManager(dataRoot, state);

    const keptPair = { subscriptionProviderId: 'xai' as const, accountSlotId: 'kept' };
    const rotatedPair = { subscriptionProviderId: 'xai' as const, accountSlotId: 'relogged' };
    const orphanPair = { subscriptionProviderId: 'xai' as const, accountSlotId: 'orphan' };

    await manager.createAccount({
      ...keptPair,
      expectedReadSet: await readSubscriptionBase(dataRoot, keptPair),
    });
    await manager.importXaiLogin('kept', syntheticOAuth('kept-v1', 'kept'));
    await manager.createAccount({
      ...rotatedPair,
      expectedReadSet: await readSubscriptionBase(dataRoot, rotatedPair),
    });
    await manager.importXaiLogin('relogged', syntheticOAuth('relogged-v1', 'relogged'));

    // Also create an orphaned active Vault reference with NO observation row in backup.
    const orphanRefId = allocateEntityId('vault');
    await state.backend().store(
      {
        referenceId: orphanRefId,
        metadata: { ownerScope: 'server', providerSubscriptionAccount: orphanPair },
        material: Buffer.from(JSON.stringify(syntheticOAuth('orphan', 'orphan'))),
      },
      async (_version, sealed) => {
        const created = await createVaultReferenceOffMain(dataRoot, {
          actor,
          ownerScope: 'server',
          referenceId: orphanRefId,
          displayName: 'Provider subscription credential',
          secretKind: 'provider-subscription-oauth',
          sealed,
        });
        return created.reference;
      }
    );

    const storeBefore = new SubscriptionAccountStore(dataRoot);
    const bindingsBefore = await storeBefore.readAllWithBindings('xai');
    const keptRefId = bindingsBefore.find((b) => b.record.accountSlotId === 'kept')!
      .activeVaultReferenceId!;
    const reloggedOldRefId = bindingsBefore.find((b) => b.record.accountSlotId === 'relogged')!
      .activeVaultReferenceId!;

    // Take a consistent portable snapshot of the backup Core DB (zero account.json anywhere).
    const stagingRoot = mkdtempSync(join(tmpdir(), 'openkit-sub-restore-staging-'));
    const replacedCopyRoot = mkdtempSync(join(tmpdir(), 'openkit-sub-restore-replaced-'));
    const scratch = mkdtempSync(join(tmpdir(), 'openkit-sub-restore-scratch-'));
    extraDirs.push(stagingRoot, replacedCopyRoot, scratch);
    mkdirSync(dirname(coreDbPath(stagingRoot)), { recursive: true });
    await snapshotSqliteToPortableCopy(coreDbPath(dataRoot), coreDbPath(stagingRoot));
    expect(existsSync(join(stagingRoot, 'server', 'files', 'provider-subscriptions'))).toBe(false);

    // Mutate the live ("replaced") deployment after backup: log out relogged-v1 and log in relogged-v2.
    await manager.logout(rotatedPair);
    await manager.importXaiLogin('relogged', syntheticOAuth('relogged-v2', 'relogged'));
    const reloggedNewRefId = (await storeBefore.readAllWithBindings('xai')).find(
      (b) => b.record.accountSlotId === 'relogged'
    )!.activeVaultReferenceId!;
    expect(reloggedNewRefId).not.toBe(reloggedOldRefId);
    mkdirSync(dirname(coreDbPath(replacedCopyRoot)), { recursive: true });
    await snapshotSqliteToPortableCopy(coreDbPath(dataRoot), coreDbPath(replacedCopyRoot));

    // Run whole-deployment Vault restore into stagingRoot against replacedCopyRoot.
    const restore = wholeVaultRestore({
      stagingRoot,
      replacedRoot: replacedCopyRoot,
      scratch,
      now: '2026-12-28T09:00:00.000Z',
      backupId: `drb_${randomUUID()}`,
      backupStartedAt: '2026-12-28T08:50:00.000Z',
    });
    await restore.serverAndUsers([], []);

    const db = new Database(coreDbPath(stagingRoot), { readonly: true });
    try {
      // 1. keptPair stays active with zero account.json on disk!
      expect(
        db.prepare(`SELECT status FROM vault_references WHERE reference_id = ?`).get(keptRefId)
      ).toEqual({ status: 'active' });
      expect(
        db.prepare(`SELECT 1 FROM vault_material WHERE reference_id = ?`).get(keptRefId)
      ).toBeDefined();

      // 2. orphanPair (missing observation) is revoked and its material erased.
      expect(
        db
          .prepare(`SELECT status, ended_reason FROM vault_references WHERE reference_id = ?`)
          .get(orphanRefId)
      ).toEqual({ status: 'revoked', ended_reason: 'restore' });
      expect(
        db.prepare(`SELECT 1 FROM vault_material WHERE reference_id = ?`).get(orphanRefId)
      ).toBeUndefined();

      // 3. reloggedOldRefId preserves its withdrawal from replacedRoot, reloggedNewRefId (post-backup)
      //    is ended by restore, and provider_subscription_accounts reconciles to logged_out.
      expect(
        db
          .prepare(`SELECT status FROM vault_references WHERE reference_id = ?`)
          .get(reloggedOldRefId)
      ).toEqual({ status: 'revoked' });
      expect(
        db
          .prepare(`SELECT status, ended_reason FROM vault_references WHERE reference_id = ?`)
          .get(reloggedNewRefId)
      ).toEqual({ status: 'revoked', ended_reason: 'restore' });
      const obsDb = openCoreSql(stagingRoot);
      try {
        expect(readSubscriptionAccountObservationInTx(obsDb.sql, rotatedPair)?.status).toBe(
          'logged_out'
        );
      } finally {
        obsDb.db.close();
      }
    } finally {
      db.close();
    }

    // Reopen restored stagingRoot through real ProviderSubscriptionAccountManager and confirm keptPair works!
    const restoredState = createVaultUnlockState({ dataRoot: stagingRoot });
    await restoredState.unlock({ masterKey });
    try {
      const restoredManager = makeManager(stagingRoot, restoredState);
      await restoredManager.load();
      expect(restoredManager.gatewayUnavailableReason(keptPair)).toBeNull();
      const handle = await restoredManager.getPairHandle(keptPair);
      expect(await handle.credentials.read('xai')).toMatchObject({
        access: 'synthetic-access-kept-v1',
      });
      expect((await restoredManager.getStatus(rotatedPair)).status).toBe('logged_out');
    } finally {
      restoredState.lock();
    }
  });
});
