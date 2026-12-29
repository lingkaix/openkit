import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { ensureConfigSpineSchema } from '../config/config-spine-sql.js';
import {
  ensureProviderSubscriptionAccountsSchema,
  readSubscriptionAccountObservationInTx,
  upsertSubscriptionAccountObservationInTx,
} from '../llm/provider-subscription-observations.js';
import { resolveActiveSubscriptionVaultBinding } from '../llm/provider-subscription-sql.js';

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

  it('selects live credential solely from active Vault pair, ignores revoked references, and blocks conflicts', () => {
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
  });
});
