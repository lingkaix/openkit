import { formatSubscriptionInstanceId } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema } from '../config/config-spine-sql.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import {
  ensureProviderSubscriptionAccountsSchema,
  readSubscriptionAccountObservationInTx,
  upsertSubscriptionAccountObservationInTx,
} from '../llm/provider-subscription-observations.js';
import {
  readSubscriptionAccountOffMain,
  resolveActiveSubscriptionVaultBinding,
  resolveActiveSubscriptionVaultBindingInTx,
} from '../llm/provider-subscription-sql.js';
import {
  applyStandingConfig,
  disposeCores,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { readSubscriptionBase } from '../test-support/runtime-config.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { createWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createVaultUnlockState } from '../vault/vault-unlock-state.js';
import { coreDbPath } from './fs-layout.js';

function makeDb(): ConfigSqlHandle {
  const db = new Database(':memory:');
  const tx: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
  ensureConfigSpineSchema(tx, 'server');
  ensureProviderSubscriptionAccountsSchema(tx);
  return tx;
}

describe('S2 provider_subscription_accounts SQL observations and Vault pair resolution', () => {
  it('preserves the winning account and its Vault version on stale edits and revokes only on exact removal', async () => {
    const fixture = await createWorkspaceFixture([allocateEntityId('usr')]);
    const { dataRoot } = fixture;
    try {
      const vault = createVaultUnlockState({ dataRoot });
      await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
      const accounts = new ProviderSubscriptionAccountManager({
        coreDb: { dataRoot },
        vaultBackend: () => vault.backend(),
        onReferenceRevoked: async () => {},
      });
      const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'team' } as const;
      const absent = await readSubscriptionBase(dataRoot, pair);
      expect(absent.expectedRevision).toBeNull();
      const created = await accounts.createAccount({ ...pair, expectedReadSet: absent });
      const { credentials } = await accounts.getPairHandle(pair);
      await credentials.modify(pair.subscriptionProviderId, async () => ({
        type: 'oauth',
        access: 'synthetic',
        refresh: 'synthetic-refresh',
        expires: Date.now() + 3600000,
        accountId: pair.accountSlotId,
      }));
      const winner = await accounts.updateAccount(pair, {
        expectedReadSet: created.readSet,
        displayName: 'Team',
      });
      const stored = await readSubscriptionAccountOffMain(dataRoot, pair);
      expect(stored?.record).toMatchObject({ displayName: 'Team', readSet: winner.readSet });
      const [active] = await vault.backend().listReferences();
      expect(active!.reference).toMatchObject({
        status: 'active',
        referenceId: stored!.activeVaultReferenceId,
      });
      const stale = { code: 'config_revision_conflict' };
      await expect(
        accounts.updateAccount(pair, {
          expectedReadSet: created.readSet,
          displayName: 'Overwritten',
        })
      ).rejects.toMatchObject(stale);
      await expect(
        accounts.updateCodexSettings(pair, { codexUseCredits: true }, created.readSet)
      ).rejects.toMatchObject(stale);
      await expect(accounts.deleteAccount(pair, created.readSet)).rejects.toMatchObject(stale);
      expect(await readSubscriptionAccountOffMain(dataRoot, pair)).toEqual(stored);
      expect(await vault.backend().listReferences()).toEqual([active]);
      await accounts.deleteAccount(pair, winner.readSet);
      expect(await readSubscriptionAccountOffMain(dataRoot, pair)).toBeNull();
      expect(await vault.backend().listReferences()).toMatchObject([
        {
          reference: {
            referenceId: active!.reference.referenceId,
            currentVersion: active!.reference.currentVersion,
            status: 'revoked',
          },
        },
      ]);
      const removed = await readSubscriptionBase(dataRoot, pair);
      expect(removed.expectedRevision).not.toBeNull();
      expect(removed.expectedRevision).not.toEqual(winner.readSet.expectedRevision);
      await expect(
        accounts.createAccount({ ...pair, expectedReadSet: absent })
      ).rejects.toMatchObject(stale);
      const recreated = await accounts.createAccount({ ...pair, expectedReadSet: removed });
      expect((await readSubscriptionAccountOffMain(dataRoot, pair))?.record.readSet).toEqual(
        recreated.readSet
      );
    } finally {
      await fixture.close();
    }
  });

  it('updates operational observations with zero standing config_revisions and enforces message rules', () => {
    const tx = makeDb();
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'team' };

    const loggedIn = upsertSubscriptionAccountObservationInTx(tx, {
      pair,
      nowIso: '2026-12-28T00:00:00.000Z',
      status: 'logged_in',
      accountLabel: 'team@example.com',
      planLabel: 'pro',
    });
    expect(loggedIn.status).toBe('logged_in');

    // Operational refresh updates updatedAt without creating any standing config_revisions!
    const refreshed = upsertSubscriptionAccountObservationInTx(tx, {
      pair,
      nowIso: '2026-12-28T00:05:00.000Z',
      status: 'error',
      message: 'Upstream token refresh timed out.',
    });
    expect(refreshed.createdAt).toBe('2026-12-28T00:00:00.000Z');
    expect(readSubscriptionAccountObservationInTx(tx, pair)?.message).toBe(
      'Upstream token refresh timed out.'
    );
    const revCount = tx.get<{ c: number }>(`SELECT COUNT(*) AS c FROM config_revisions`)?.c;
    expect(revCount).toBe(0);

    // Rejects missing message on error/unavailable and rejects stray message on logged_in.
    expect(() =>
      upsertSubscriptionAccountObservationInTx(tx, {
        pair,
        nowIso: '2026-12-28T00:06:00.000Z',
        status: 'unavailable',
      })
    ).toThrow(/requires a safe non-empty message/i);

    expect(() =>
      upsertSubscriptionAccountObservationInTx(tx, {
        pair,
        nowIso: '2026-12-28T00:07:00.000Z',
        status: 'logged_in',
        message: 'should not be allowed',
      })
    ).toThrow(/must not carry a message/i);
  });

  it('selects live credential solely from active Vault pair, ignores revoked references, and blocks conflicts', async () => {
    const pair = { subscriptionProviderId: 'openai-codex' as const, accountSlotId: 'main' };
    expect(
      resolveActiveSubscriptionVaultBinding({
        pair,
        activeReferences: [
          {
            referenceId: 'ref_old',
            status: 'revoked',
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'main',
          },
          {
            referenceId: 'ref_other_slot',
            status: 'active',
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'backup',
          },
          {
            referenceId: 'ref_other_provider',
            status: 'active',
            subscriptionProviderId: 'xai',
            accountSlotId: 'main',
          },
          {
            referenceId: 'ref_live',
            status: 'active',
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'main',
          },
        ],
      })
    ).toEqual({ status: 'bound', referenceId: 'ref_live' });

    expect(
      resolveActiveSubscriptionVaultBinding({
        pair,
        activeReferences: [
          {
            referenceId: 'ref_other_slot',
            status: 'active',
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'backup',
          },
          {
            referenceId: 'ref_1',
            status: 'active',
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'main',
          },
          {
            referenceId: 'ref_2',
            status: 'active',
            subscriptionProviderId: 'openai-codex',
            accountSlotId: 'main',
          },
        ],
      })
    ).toEqual({ status: 'conflict', referenceIds: ['ref_1', 'ref_2'] });

    // Also prove SQL pair filtering isolates active slots and providers inside C SQLite.
    const fixture = await createWorkspaceFixture([allocateEntityId('usr')]);
    const { dataRoot } = fixture;
    try {
      const vault = createVaultUnlockState({ dataRoot });
      await vault.unlock({ masterKey: Buffer.alloc(32, 9) });
      const accounts = new ProviderSubscriptionAccountManager({
        coreDb: { dataRoot },
        vaultBackend: () => vault.backend(),
        onReferenceRevoked: async () => {},
      });
      const backupPair = {
        subscriptionProviderId: 'openai-codex',
        accountSlotId: 'backup',
      } as const;
      const xaiPair = { subscriptionProviderId: 'xai', accountSlotId: 'main' } as const;
      for (const targetPair of [pair, backupPair, xaiPair]) {
        const base = await readSubscriptionBase(dataRoot, targetPair);
        await accounts.createAccount({ ...targetPair, expectedReadSet: base });
        const { credentials } = await accounts.getPairHandle(targetPair);
        await credentials.modify(targetPair.subscriptionProviderId, async () => ({
          type: 'oauth',
          access: `synthetic-${targetPair.subscriptionProviderId}-${targetPair.accountSlotId}`,
          refresh: `refresh-${targetPair.subscriptionProviderId}-${targetPair.accountSlotId}`,
          expires: Date.now() + 3_600_000,
          accountId: targetPair.accountSlotId,
        }));
      }
      await accounts.logout(pair);
      const { credentials: mainCreds } = await accounts.getPairHandle(pair);
      await mainCreds.modify(pair.subscriptionProviderId, async () => ({
        type: 'oauth',
        access: 'synthetic-main-relogin',
        refresh: 'refresh-main-relogin',
        expires: Date.now() + 3_600_000,
        accountId: pair.accountSlotId,
      }));
      const expectedMainRefId = (await readSubscriptionAccountOffMain(dataRoot, pair))
        ?.activeVaultReferenceId;
      expect(expectedMainRefId).toBeTruthy();
      const db = new Database(coreDbPath(dataRoot), { readonly: true });
      try {
        const readTx: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            db.prepare(sql).get(...params) as T | undefined,
          all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
            db.prepare(sql).all(...params) as T[],
          run: () => {
            throw new Error('readonly');
          },
        };
        expect(resolveActiveSubscriptionVaultBindingInTx(readTx, pair)).toEqual({
          status: 'bound',
          referenceId: expectedMainRefId,
        });
      } finally {
        db.close();
      }
    } finally {
      await fixture.close();
    }
  });

  it('preserves standing extensions and requiredFeatures across account rename and Codex settings edits', async () => {
    try {
      const team = await seedTeam();
      await placeVaultKey(team.dataRoot);
      const core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
      const adminAuth = team.administrator.session;
      const pair = { subscriptionProviderId: 'openai-codex', accountSlotId: 'ext-slot' } as const;
      const key = {
        scopeKind: 'server' as const,
        ownerId: 'server',
        kind: 'subscription' as const,
        instanceId: formatSubscriptionInstanceId(pair.subscriptionProviderId, pair.accountSlotId),
      };

      const absentHead = await readStandingConfig(core, adminAuth, key);
      ok(
        await core.call(
          'provider-subscription.account-create',
          { ...pair, expectedReadSet: absentHead.readSet },
          adminAuth
        )
      );

      const createdHead = await readStandingConfig(core, adminAuth, key);
      const extensions = {
        schemaVersion: 1,
        futureNote: 'keep-across-edits',
        nested: { flag: true },
      };
      const seededHead = await applyStandingConfig(
        core,
        adminAuth,
        key,
        {
          schemaVersion: 1,
          requiredFeatures: [],
          subscriptionProviderId: pair.subscriptionProviderId,
          accountSlotId: pair.accountSlotId,
          displayName: 'Original Name',
          codexAutoUseWeeklyReset: false,
          extensions,
        },
        createdHead,
        'Seed standing extensions on subscription account'
      );

      ok(
        await core.call(
          'provider-subscription.account-update',
          { ...pair, displayName: 'Renamed Account', expectedReadSet: seededHead.readSet },
          adminAuth
        )
      );
      const afterRename = await readStandingConfig(core, adminAuth, key);
      expect(afterRename.document).toEqual({
        schemaVersion: 1,
        requiredFeatures: [],
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        displayName: 'Renamed Account',
        codexAutoUseWeeklyReset: false,
        extensions,
      });

      ok(
        await core.call(
          'provider-subscription.codex-settings',
          {
            ...pair,
            expectedReadSet: afterRename.readSet,
            settings: {
              codexAutoUseWeeklyReset: true,
              codexAutoUseExpiringReset: true,
              codexUseCredits: true,
            },
          },
          adminAuth
        )
      );
      const afterCodexEdit = await readStandingConfig(core, adminAuth, key);
      expect(afterCodexEdit.document).toEqual({
        schemaVersion: 1,
        requiredFeatures: [],
        subscriptionProviderId: pair.subscriptionProviderId,
        accountSlotId: pair.accountSlotId,
        displayName: 'Renamed Account',
        codexAutoUseWeeklyReset: true,
        codexAutoUseExpiringReset: true,
        codexUseCredits: true,
        extensions,
      });
    } finally {
      await disposeCores();
    }
  });
});
