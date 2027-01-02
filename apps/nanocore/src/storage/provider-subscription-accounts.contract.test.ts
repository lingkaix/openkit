import { randomUUID } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { setTimeout } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { checkCodexResetAuditOffMain } from '../capability/gateway-storage.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule, type GatewayModule } from '../composition/gateway.js';
import { ProviderSubscriptionAccountManager } from '../llm/provider-subscription-accounts.js';
import { createProviderSubscriptionOperationImplementations } from '../llm/provider-subscription-operation-implementations.js';
import {
  deleteSubscriptionAccountOffMain,
  upsertSubscriptionObservationOffMain,
} from '../llm/provider-subscription-sql.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { openRuntimeConfig, readSubscriptionBase } from '../test-support/runtime-config.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import * as vaultStorage from '../vault/vault-storage.js';
import { createVaultUnlockState, type VaultUnlockState } from '../vault/vault-unlock-state.js';
import { ControlStoreWorkerError } from './control-store-worker-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { openCoreDb } from './db.js';
import { shutdownFileWorker } from './file-worker-client.js';
import { CORE_CALLER } from './storage-caller.js';

vi.mock('../vault/vault-storage.js', { spy: true });
vi.mock('../llm/provider-subscription-sql.js', { spy: true });

const CHECK_MS = 5 * 60_000;
const PROVIDER = 'openai-codex';
const PROVIDER_URL = 'https://chatgpt.com/backend-api/wham/';

/** One call that the stand-in provider got. The provider answers it when the case says so. */
interface ProviderCall {
  readonly path: string;
  readonly account: string;
  readonly redeemRequestId?: string;
  readonly creditId?: string;
  readonly answer: () => void;
  /** The provider worked on the call, and its answer never arrives. */
  readonly loseAnswer: () => void;
}

/**
 * Every five minutes Core uses a limit reset of an account that would expire soon. The provider is a
 * stand-in, and the accounts, their secrets and the Audit are those of a running Core. The anchors are
 * A-FLT-60 and A-FLT-63 in docs/core/fault-tolerance.md.
 */
describe('the use of limit resets that expire soon', () => {
  let fixture: WorkspaceFixture;
  let gateway: GatewayModule;
  let vault: VaultUnlockState;
  let stopping: AbortController;
  let calls: ProviderCall[];

  /** What the Audit says of one reset request. */
  const auditOf = async (account: string, redeemRequestId: string) => {
    const resource = `provider-subscription:${PROVIDER}:${account}`;
    const { prior } = await checkCodexResetAuditOffMain(fixture.dataRoot, {
      redeemRequestId,
      resetResourcePrefix: `${resource}:reset-credit:`,
      accountResource: resource,
    });
    return prior && { action: prior.action, outcome: prior.outcome, errorCode: prior.errorCode };
  };
  const nextCall = async (path: string, account: string): Promise<ProviderCall> => {
    const isNext = (call: ProviderCall) => call.path === path && call.account === account;
    await vi.waitFor(() => expect(calls.some(isNext)).toBe(true), { timeout: 10_000 });
    return calls.find(isNext)!;
  };
  const passTime = () => vi.advanceTimersByTime(CHECK_MS);

  beforeEach(async () => {
    fixture = await createWorkspaceFixture([allocateEntityId('usr')]);
    const { dataRoot } = fixture;
    calls = [];
    stopping = new AbortController();
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const path = url.slice(PROVIDER_URL.length);
      const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
      const answers: Record<string, unknown> = {
        usage: {
          plan_type: 'pro',
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: {
              used_percent: 40,
              limit_window_seconds: 18_000,
              reset_after_seconds: 60,
              reset_at: Math.floor(Date.now() / 1_000) + 60,
            },
          },
          rate_limit_reset_credits: { available_count: 1 },
        },
        'rate-limit-reset-credits': {
          available_count: 1,
          credits: [
            { id: 'credit', status: 'available', reset_type: 'weekly', expires_at: expiresAt },
          ],
        },
        'rate-limit-reset-credits/consume': { code: 'reset', windows_reset: true },
      };
      return new Promise<Response>((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        calls.push({
          path,
          account: new Headers(init.headers).get('ChatGPT-Account-ID') ?? '',
          ...(init.body
            ? {
                redeemRequestId: JSON.parse(String(init.body)).redeem_request_id,
                creditId: JSON.parse(String(init.body)).credit_id,
              }
            : {}),
          answer: () => resolve(Response.json(answers[path])),
          loseAnswer: () => reject(new TypeError('fetch failed')),
        });
      });
    });
    // Only the clock of the job stands still. All other waiting is real.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vault = createVaultUnlockState({ dataRoot });
    await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
    gateway = createGatewayModule({
      dataRoot,
      vault,
      shutdown: stopping.signal,
      runtimeConfig: await openRuntimeConfig({ dataRoot, mode: 'local' }),
    } as unknown as CoreServices);
    const accounts = gateway.providerSubscriptionAccountManager;
    for (const accountSlotId of ['a-damaged', 'b-first', 'c-second']) {
      const pair = { subscriptionProviderId: PROVIDER, accountSlotId } as const;
      await accounts.createAccount({
        ...pair,
        expectedReadSet: await readSubscriptionBase(fixture.dataRoot, pair),
      });
      const { credentials } = await accounts.getPairHandle(pair);
      await credentials.modify(PROVIDER, async () => ({
        type: 'oauth',
        access: `FAKE-access-of-${accountSlotId}`,
        refresh: 'FAKE-refresh',
        expires: Date.now() + 60 * 60_000,
        accountId: accountSlotId,
      }));
    }
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await shutdownFileWorker();
    await fixture.close();
  });

  it('gives each account its turn, off the main thread, and ends with Core', async () => {
    // Only the first account has an unreadable observation. Its Vault binding is intact.
    await shutdownCoreStorageClient(fixture.dataRoot, { drain: true });
    const core = openCoreDb(fixture.dataRoot);
    try {
      expect(
        core.sqlite
          .prepare(
            "UPDATE provider_subscription_accounts SET updated_at = 'not-a-timestamp' WHERE provider_id = ? AND slot_id = ?"
          )
          .run(PROVIDER, 'a-damaged').changes
      ).toBe(1);
    } finally {
      core.sqlite.close();
    }
    await gateway.recover?.();
    await gateway.start?.();
    const { spies, restore } = watchFilesOfThisThread();
    try {
      passTime();
      const usage = await nextCall('usage', 'b-first');
      // The next checks come while this one still waits for the provider.
      passTime();
      passTime();
      usage.answer();
      (await nextCall('rate-limit-reset-credits', 'b-first')).answer();
      const reset = await nextCall('rate-limit-reset-credits/consume', 'b-first');
      const action = 'provider_subscription.reset.expiring';
      expect(await auditOf('b-first', reset.redeemRequestId!)).toEqual({
        action,
        outcome: 'unknown',
        errorCode: null,
      });
      reset.answer();

      (await nextCall('usage', 'c-second')).answer();
      expect(await auditOf('b-first', reset.redeemRequestId!)).toEqual({
        action,
        outcome: 'succeeded',
        errorCode: 'codex_reset_reset_windows_reset',
      });
      (await nextCall('rate-limit-reset-credits', 'c-second')).answer();
      const cut = await nextCall('rate-limit-reset-credits/consume', 'c-second');

      // The Gateway ends after the work on its accounts, so their Audit is still written.
      let hasStopped = false;
      const stopped = Promise.resolve(gateway.stop?.()).then(() => {
        hasStopped = true;
      });
      await setTimeout(200);
      expect(hasStopped).toBe(false);
      // Core does not wait for the provider, so nobody knows whether this reset was used.
      stopping.abort();
      await stopped;
      expect(await auditOf('c-second', cut.redeemRequestId!)).toEqual({
        action,
        outcome: 'unknown',
        errorCode: 'codex_reset_unknown',
      });
      passTime();
      expect(calls.map(({ account, path }) => `${account} ${path}`)).toEqual(
        ['b-first', 'c-second'].flatMap((account) => [
          `${account} usage`,
          `${account} rate-limit-reset-credits`,
          `${account} rate-limit-reset-credits/consume`,
        ])
      );
      for (const spy of spies) expect(spy.mock.calls, spy.getMockName()).toEqual([]);
    } finally {
      restore();
    }
  });

  it('uses one limit reset for a request that a person repeats, and gives its recorded outcome', async () => {
    const accounts = gateway.providerSubscriptionAccountManager;
    const pair = { subscriptionProviderId: PROVIDER, accountSlotId: 'b-first' } as const;
    const redeemRequestId = randomUUID();
    const CONSUME = 'rate-limit-reset-credits/consume';
    const used = () => calls.filter(({ path }) => path === CONSUME);
    const nextUse = async (count: number) => {
      await vi.waitFor(() => expect(used()).toHaveLength(count), { timeout: 10_000 });
      return used()[count - 1]!;
    };

    const first = accounts.useCodexReset(pair, redeemRequestId);
    (await nextCall('usage', 'b-first')).answer();
    (await nextCall('rate-limit-reset-credits', 'b-first')).answer();
    (await nextUse(1)).loseAnswer();
    expect(await first).toMatchObject({ redeemRequestId, outcome: 'unknown' });

    // Another request cannot use a second reset while nobody knows the end of the first.
    await expect(accounts.useCodexReset(pair, randomUUID())).rejects.toMatchObject({
      code: 'provider_subscription_reset_conflict',
    });
    expect(used()).toHaveLength(1);

    // The repeat asks the provider for the same reset under the same request.
    const repeated = accounts.useCodexReset(pair, redeemRequestId);
    (await nextUse(2)).answer();
    const outcome = await repeated;
    expect(outcome).toEqual({
      ...pair,
      redeemRequestId,
      creditId: 'credit',
      outcome: 'reset',
      windowsReset: true,
    });
    expect(used().map(({ creditId, redeemRequestId: id }) => ({ creditId, id }))).toEqual([
      { creditId: 'credit', id: redeemRequestId },
      { creditId: 'credit', id: redeemRequestId },
    ]);

    // The answer to the person was lost. The outcome is recorded, so the provider gets no call.
    const before = calls.length;
    expect(await accounts.useCodexReset(pair, redeemRequestId)).toEqual(outcome);
    expect(calls).toHaveLength(before);
  });

  /** The storage makes the next write of this kind. Its answer is lost, and Core cannot read the end. */
  const loseStorage = async (write: 'advanceVaultReferenceOffMain') => {
    type Write = (...input: never[]) => Promise<unknown>;
    const real = await vi.importActual<Record<typeof write, Write>>('../vault/vault-storage.js');
    const spies: Record<typeof write, unknown> = vaultStorage;
    vi.mocked(spies[write] as Write).mockImplementationOnce(async (...input) => {
      await real[write](...input);
      throw new ControlStoreWorkerError('commit-unknown', 'unknown');
    });
  };

  // The recovery-required error of docs/core/protocol.md: an outcome without proof.
  it('says that nobody knows whether a refreshed credential is stored when the answer is lost', async () => {
    const pair = { subscriptionProviderId: PROVIDER, accountSlotId: 'b-first' } as const;
    const { credentials } = await gateway.providerSubscriptionAccountManager.getPairHandle(pair);
    await loseStorage('advanceVaultReferenceOffMain');
    await expect(
      credentials.modify(PROVIDER, async () => ({
        type: 'oauth',
        access: 'FAKE-refreshed',
        refresh: 'FAKE-refresh',
        expires: Date.now() + 60 * 60_000,
        accountId: 'b-first',
      }))
    ).rejects.toMatchObject({ code: 'recovery_required' });
    const rotations = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
      ({ action }) => action === 'provider_subscription.credential.rotate'
    );
    expect(rotations).toMatchObject([{ outcome: 'unknown', errorCode: 'recovery_required' }]);
    // A lost reply cannot postpone a committed replacement.
    expect(await credentials.read(PROVIDER)).toMatchObject({ access: 'FAKE-refreshed' });
  });

  // A-VLT-2. An incomplete observation cannot change which Vault pair is active.
  it('finds an unfinished sign-in by provider and slot without choosing it for another account', async () => {
    const { dataRoot } = fixture;
    const pair = { subscriptionProviderId: PROVIDER, accountSlotId: 'unfinished' } as const;
    const accounts = gateway.providerSubscriptionAccountManager;
    await accounts.createAccount({
      ...pair,
      expectedReadSet: await readSubscriptionBase(fixture.dataRoot, pair),
    });
    const { credentials } = await accounts.getPairHandle(pair);
    await credentials.modify(PROVIDER, async () => ({
      type: 'oauth',
      access: 'fixture-login',
      refresh: 'fixture-refresh',
      expires: Date.now() + 60 * 60_000,
      accountId: pair.accountSlotId,
    }));
    const observed = await upsertSubscriptionObservationOffMain(dataRoot, {
      ...pair,
      status: 'logged_out',
      nowIso: new Date().toISOString(),
    });
    expect(observed.status).toBe('logged_out');
    vault.lock();
    await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
    const reopened = new ProviderSubscriptionAccountManager({
      coreDb: { dataRoot },
      vaultBackend: () => vault.backend(),
      onReferenceRevoked: async () => {},
    });
    const entries = async () =>
      (await vault.backend().listReferences()).filter(
        (row) => row.providerSubscriptionAccount?.accountSlotId === pair.accountSlotId
      );
    const [live] = await entries();
    expect(live).toMatchObject({
      providerSubscriptionAccount: pair,
      reference: { status: 'active' },
    });
    await reopened.deleteAccount(pair, observed.readSet);
    expect(await entries()).toMatchObject([
      {
        reference: { referenceId: live!.reference.referenceId, status: 'revoked' },
        providerSubscriptionAccount: pair,
      },
    ]);
    const other = await reopened.getPairHandle({ ...pair, accountSlotId: 'c-second' });
    expect(await other.credentials.read(PROVIDER)).toMatchObject({ accountId: 'c-second' });
  });

  it('keeps the bound credential in use when a delete loses to a rename', async () => {
    const pair = { subscriptionProviderId: PROVIDER, accountSlotId: 'b-first' } as const;
    const ended: string[] = [];
    const accounts = new ProviderSubscriptionAccountManager({
      coreDb: { dataRoot: fixture.dataRoot },
      vaultBackend: () => vault.backend(),
      onReferenceRevoked: async (id) => {
        ended.push(id);
      },
    });
    const handle = await accounts.getPairHandle(pair);
    const credential = await handle.credentials.read(PROVIDER);
    expect(credential).toMatchObject({ accountId: pair.accountSlotId });
    const binding = await handle.getBindingIdentity();
    expect(binding).toBeDefined();
    const review = (await accounts.getStatus(pair)).readSet;
    const renamed = await accounts.updateAccount(pair, {
      displayName: 'Renamed',
      expectedReadSet: review,
    });
    await expect(accounts.deleteAccount(pair, review)).rejects.toMatchObject({
      code: 'config_revision_conflict',
    });
    expect(ended).toEqual([]);
    expect(await handle.getBindingIdentity()).toBe(binding);
    expect(await handle.credentials.read(PROVIDER)).toEqual(credential);
    expect(await accounts.getStatus(pair)).toMatchObject({
      displayName: 'Renamed',
      readSet: renamed.readSet,
      status: 'logged_in',
    });
    await accounts.deleteAccount(pair, renamed.readSet);
    expect(ended).toHaveLength(1);
    expect(binding).toMatch(`${ended[0]}:`);
    expect(await handle.getBindingIdentity()).toBeUndefined();
  });

  it('keeps a pending sign-in on stale deletion and ignores its late answer after confirmed removal', async () => {
    const accounts = gateway.providerSubscriptionAccountManager;
    const pair = { subscriptionProviderId: PROVIDER, accountSlotId: 'pending' } as const;
    await accounts.createAccount({
      ...pair,
      expectedReadSet: await readSubscriptionBase(fixture.dataRoot, pair),
    });
    const handle = await accounts.getPairHandle(pair);
    const before = await vault.backend().listReferences();
    let aborted = false;
    const login = vi
      .spyOn(handle.models.getProvider(PROVIDER)!.auth.oauth!, 'login')
      .mockImplementation(async (interaction) => {
        interaction.notify({
          type: 'device_code',
          userCode: 'TEST-CODE',
          verificationUri: 'https://auth.example.invalid/device',
        });
        await new Promise<void>((resolve) =>
          interaction.signal!.addEventListener('abort', () => resolve(), { once: true })
        );
        aborted = true;
        return {
          type: 'oauth',
          access: 'synthetic-late',
          refresh: 'synthetic-refresh',
          expires: Date.now() + 3600000,
          accountId: pair.accountSlotId,
        };
      });
    try {
      const pending = await accounts.startLogin(pair);
      expect(pending.interaction?.interactionId).toBeDefined();
      const renamed = await accounts.updateAccount(pair, {
        displayName: 'New name',
        expectedReadSet: pending.readSet,
      });
      await expect(accounts.deleteAccount(pair, pending.readSet)).rejects.toMatchObject({
        code: 'config_revision_conflict',
      });
      expect(aborted).toBe(false);
      expect(await accounts.getStatus(pair)).toMatchObject({
        status: 'pending',
        interaction: pending.interaction,
        readSet: renamed.readSet,
      });
      await accounts.deleteAccount(pair, renamed.readSet);
      expect(aborted).toBe(true);
      await expect(accounts.getPairHandle(pair)).rejects.toMatchObject({
        code: 'provider_subscription_account_not_found',
      });
      expect(await vault.backend().listReferences()).toEqual(before);
    } finally {
      login.mockRestore();
    }
  });

  // The anchor is A-VLT-13 in docs/core/vault.md.
  it.each(['checkpoint', 'record'] as const)(
    'ends the open uses of a removed account before the answer, also when its %s does not follow',
    async (step) => {
      const pair = { subscriptionProviderId: PROVIDER, accountSlotId: 'b-first' } as const;
      const ended: string[] = [];
      const accounts = new ProviderSubscriptionAccountManager({
        coreDb: { dataRoot: fixture.dataRoot },
        vaultBackend: () => vault.backend(),
        onReferenceRevoked: async (referenceId) => {
          ended.push(referenceId);
        },
      });
      const review = (await accounts.getStatus(pair)).readSet;
      if (step === 'checkpoint') {
        const checkpoint = vi
          .spyOn(getCoreStorageClient(fixture.dataRoot), 'checkpoint')
          .mockResolvedValueOnce(false)
          .mockResolvedValueOnce(false);
        try {
          await accounts.deleteAccount(pair, review);
          expect(checkpoint).toHaveBeenCalledTimes(2);
        } finally {
          checkpoint.mockRestore();
        }
      } else {
        const real = await vi.importActual<typeof import('../llm/provider-subscription-sql.js')>(
          '../llm/provider-subscription-sql.js'
        );
        let committed = false;
        vi.mocked(deleteSubscriptionAccountOffMain).mockImplementationOnce(async (...args) => {
          await real.deleteSubscriptionAccountOffMain(...args);
          committed = true;
          throw new ControlStoreWorkerError('commit-unknown', 'unknown');
        });
        await expect(accounts.deleteAccount(pair, review)).rejects.toMatchObject({
          code: 'recovery_required',
        });
        expect(committed).toBe(true);
        expect(ended).toHaveLength(1);
        // The same request completes the removal.
        await accounts.deleteAccount(pair, review);
      }
      expect(new Set(ended).size).toBe(1);
      await expect(accounts.getPairHandle(pair)).rejects.toMatchObject({
        code: 'provider_subscription_account_not_found',
      });
      await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
      const revoked = (await vault.backend().listReferences()).filter(
        (one) => one.reference.status === 'revoked'
      );
      expect(revoked.map(({ reference }) => reference.referenceId)).toEqual([ended[0]]);
    }
  );

  it('tells the two login failures and the quota and reset refusals apart', async () => {
    const accounts = gateway.providerSubscriptionAccountManager;
    const ops = createProviderSubscriptionOperationImplementations({
      accountManager: accounts,
      boundProviderIds: () => [],
    });
    const userId = fixture.memberIds[0]!;
    const context = {
      kind: 'public',
      actor: { kind: 'local', userId },
      actorRef: { kind: 'user', id: userId },
      caller: CORE_CALLER,
      modelRole: null,
    } as AdmittedOperationContext;
    const openSlot = async (accountSlotId: string) => {
      const pair = { subscriptionProviderId: PROVIDER, accountSlotId } as const;
      await accounts.createAccount({
        ...pair,
        expectedReadSet: await readSubscriptionBase(fixture.dataRoot, pair),
      });
      return pair;
    };
    const refused = await openSlot('login-refused');
    const refusedHandle = await accounts.getPairHandle(refused);
    vi.spyOn(refusedHandle.models.getProvider(PROVIDER)!.auth.oauth!, 'login').mockImplementation(
      async (interaction) => {
        interaction.notify?.({
          type: 'device_code',
          userCode: 'REFUSED',
          verificationUri: 'https://auth.example.invalid/device',
        });
        throw new Error('provider refused');
      }
    );
    await ops['provider-subscription.login-start']({ ...refused, mode: 'device_code' }, context);
    await vi.waitFor(async () => {
      await expect(
        ops['provider-subscription.account-status'](refused, context)
      ).resolves.toMatchObject({
        message: 'The provider refused this login.',
        status: 'error',
      });
    });

    const unsaved = await openSlot('login-unsaved');
    const unsavedHandle = await accounts.getPairHandle(unsaved);
    vi.spyOn(unsavedHandle.models.getProvider(PROVIDER)!.auth.oauth!, 'login').mockImplementation(
      async (interaction) => {
        interaction.notify?.({
          type: 'device_code',
          userCode: 'UNSAVED',
          verificationUri: 'https://auth.example.invalid/device',
        });
        return {
          type: 'oauth',
          access: 'synthetic-access',
          refresh: 'synthetic-refresh',
          expires: Date.now() + 3_600_000,
          accountId: unsaved.accountSlotId,
        };
      }
    );
    const save = vi
      .spyOn(vaultStorage, 'createVaultReferenceOffMain')
      .mockRejectedValueOnce(new Error('vault failed'));
    try {
      await ops['provider-subscription.login-start']({ ...unsaved, mode: 'device_code' }, context);
      await vi.waitFor(async () => {
        await expect(
          ops['provider-subscription.account-status'](unsaved, context)
        ).resolves.toMatchObject({
          message:
            'OpenKit could not save this login. Check the account before starting another login.',
          status: 'error',
        });
      });
    } finally {
      save.mockRestore();
    }

    const bare = await openSlot('quota-bare');
    await expect(ops['provider-subscription.account-quota'](bare, context)).rejects.toMatchObject({
      code: 'provider_subscription_account_refresh',
      status: 409,
      message: 'Connect or refresh the account.',
    });
    vi.stubGlobal('fetch', () => Promise.reject(new Error('provider did not answer')));
    await expect(
      ops['provider-subscription.account-quota'](
        { subscriptionProviderId: PROVIDER, accountSlotId: 'b-first' },
        context
      )
    ).rejects.toMatchObject({
      code: 'provider_subscription_provider_unanswered',
      status: 503,
      message: 'The provider did not answer. Wait and try later.',
    });

    const redeemRequestId = '00000000-0000-4000-8000-000000000010';
    await expect(
      ops['provider-subscription.account-use-reset']({ ...bare, redeemRequestId }, context)
    ).rejects.toMatchObject({
      code: 'provider_subscription_account_not_connected',
      status: 409,
      message: 'Connect the account. No reset was used.',
    });
    const unsigned = await accounts.getPairHandle({
      subscriptionProviderId: PROVIDER,
      accountSlotId: 'c-second',
    });
    await unsigned.credentials.modify(PROVIDER, async () => ({
      type: 'oauth',
      access: 'synthetic-access',
      refresh: 'synthetic-refresh',
      expires: Date.now() + 3_600_000,
    }));
    await expect(
      ops['provider-subscription.account-use-reset'](
        {
          subscriptionProviderId: PROVIDER,
          accountSlotId: 'c-second',
          redeemRequestId: '00000000-0000-4000-8000-000000000011',
        },
        context
      )
    ).rejects.toMatchObject({
      code: 'provider_subscription_sign_in_again',
      status: 409,
      message: 'Sign in again. No reset was used.',
    });
    await expect(
      ops['provider-subscription.account-use-reset'](
        {
          subscriptionProviderId: PROVIDER,
          accountSlotId: 'b-first',
          redeemRequestId: '00000000-0000-4000-8000-000000000012',
        },
        context
      )
    ).rejects.toMatchObject({
      code: 'provider_subscription_quota_unanswered',
      status: 503,
      message: 'The quota service did not answer. Wait and try later. No reset was used.',
    });
  });

  it('answers a repeated reset request from its earlier record even after the account is signed out', async () => {
    const accounts = gateway.providerSubscriptionAccountManager;
    const ops = createProviderSubscriptionOperationImplementations({
      accountManager: accounts,
      boundProviderIds: () => [],
    });
    const userId = fixture.memberIds[0]!;
    const context = {
      kind: 'public',
      actor: { kind: 'local', userId },
      actorRef: { kind: 'user', id: userId },
      caller: CORE_CALLER,
      modelRole: null,
    } as AdmittedOperationContext;

    const lostPair = { subscriptionProviderId: PROVIDER, accountSlotId: 'b-first' } as const;
    const lostRequestId = randomUUID();
    const first = ops['provider-subscription.account-use-reset'](
      { ...lostPair, redeemRequestId: lostRequestId },
      context
    );
    (await nextCall('usage', 'b-first')).answer();
    (await nextCall('rate-limit-reset-credits', 'b-first')).answer();
    (await nextCall('rate-limit-reset-credits/consume', 'b-first')).loseAnswer();
    await expect(first).resolves.toMatchObject({
      redeemRequestId: lostRequestId,
      outcome: 'unknown',
    });

    // Repeating the same redeemRequestId while the quota/reset service is silent must still report
    // unknown and never claim "No reset was used."
    const silentRepeat = ops['provider-subscription.account-use-reset'](
      { ...lostPair, redeemRequestId: lostRequestId },
      context
    );
    (await nextCall('rate-limit-reset-credits/consume', 'b-first')).loseAnswer();
    await expect(silentRepeat).resolves.toMatchObject({
      ...lostPair,
      redeemRequestId: lostRequestId,
      outcome: 'unknown',
    });

    // Sign out the account after the sent reset's answer was lost.
    await ops['provider-subscription.account-logout'](lostPair, context);

    // Repeating the same redeemRequestId must report unknown, never "No reset was used."
    const beforeRepeat = calls.length;
    await expect(
      ops['provider-subscription.account-use-reset'](
        { ...lostPair, redeemRequestId: lostRequestId },
        context
      )
    ).resolves.toMatchObject({
      ...lostPair,
      redeemRequestId: lostRequestId,
      outcome: 'unknown',
    });
    expect(calls).toHaveLength(beforeRepeat);

    // A brand-new redeemRequestId on the signed-out account has no earlier record, so it says No reset was used.
    await expect(
      ops['provider-subscription.account-use-reset'](
        { ...lostPair, redeemRequestId: randomUUID() },
        context
      )
    ).rejects.toMatchObject({
      code: 'provider_subscription_account_not_connected',
      message: 'Connect the account. No reset was used.',
    });

    // A reset whose result was known also returns that known result after the account is signed out.
    const knownPair = { subscriptionProviderId: PROVIDER, accountSlotId: 'c-second' } as const;
    const knownRequestId = randomUUID();
    const confirmed = ops['provider-subscription.account-use-reset'](
      { ...knownPair, redeemRequestId: knownRequestId },
      context
    );
    (await nextCall('usage', 'c-second')).answer();
    (await nextCall('rate-limit-reset-credits', 'c-second')).answer();
    (await nextCall('rate-limit-reset-credits/consume', 'c-second')).answer();
    const settled = await confirmed;
    expect(settled).toMatchObject({
      ...knownPair,
      redeemRequestId: knownRequestId,
      outcome: 'reset',
    });
    await ops['provider-subscription.account-logout'](knownPair, context);
    const beforeKnownRepeat = calls.length;
    await expect(
      ops['provider-subscription.account-use-reset'](
        { ...knownPair, redeemRequestId: knownRequestId },
        context
      )
    ).resolves.toEqual(settled);
    expect(calls).toHaveLength(beforeKnownRepeat);
  });
});

/** Counts the uses of files by this thread. The workers with the files have their own `fs`. */
function watchFilesOfThisThread() {
  const load = createRequire(import.meta.url);
  const fs = load('node:fs') as typeof import('node:fs');
  const promises = load('node:fs/promises') as typeof import('node:fs/promises');
  const spies = [
    ...(['openSync', 'readFileSync', 'writeFileSync', 'readdirSync', 'lstatSync'] as const).map(
      (name) => vi.spyOn(fs, name).mockName(name)
    ),
    ...(['open', 'readFile', 'writeFile', 'readdir', 'lstat'] as const).map((name) =>
      vi.spyOn(promises, name).mockName(`promises.${name}`)
    ),
  ];
  syncBuiltinESMExports();
  return {
    spies,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
      syncBuiltinESMExports();
    },
  };
}
