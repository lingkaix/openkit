import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listServerAuditEvents } from '../audit-events.js';
import { checkCodexResetAuditOffMain } from '../capability/gateway-storage.js';
import type { CoreServices } from '../composition/core-module.js';
import { createGatewayModule, type GatewayModule } from '../composition/gateway.js';
import { createRuntimeConfigManager } from '../config/runtime-config.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  FileWorkerError,
  fileWorkerVault,
  shutdownFileWorker,
} from '../storage/file-worker-client.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import {
  createWorkspaceFixture,
  type WorkspaceFixture,
} from '../test-support/workspace-fixture.js';
import * as vaultStorage from '../vault/vault-storage.js';
import { createVaultUnlockState, type VaultUnlockState } from '../vault/vault-unlock-state.js';
import { ProviderSubscriptionAccountManager } from './provider-subscription-accounts.js';

vi.mock('../storage/file-worker-client.js', { spy: true });
vi.mock('../vault/vault-storage.js', { spy: true });

const CHECK_MS = 5 * 60_000;
const PROVIDER = 'openai-codex';
const DAMAGED = `server/files/provider-subscriptions/${PROVIDER}/accounts/a-damaged`;
const PROVIDER_URL = 'https://chatgpt.com/backend-api/wham/';

/** One call that the stand-in provider got. The provider answers it when the case says so. */
interface ProviderCall {
  readonly path: string;
  readonly account: string;
  readonly redeemRequestId?: string;
  readonly answer: () => void;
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
  let intact: string;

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
            ? { redeemRequestId: JSON.parse(String(init.body)).redeem_request_id }
            : {}),
          answer: () => resolve(Response.json(answers[path])),
        });
      });
    });
    // Only the clock of the job stands still. All other waiting is real.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vault = createVaultUnlockState({ backendKind: 'encrypted-file', dataRoot });
    await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
    gateway = createGatewayModule({
      dataRoot,
      vault,
      shutdown: stopping.signal,
      runtimeConfig: createRuntimeConfigManager({ dataRoot }),
    } as unknown as CoreServices);
    const accounts = gateway.providerSubscriptionAccountManager;
    for (const accountSlotId of ['a-damaged', 'b-first', 'c-second']) {
      const pair = { subscriptionProviderId: PROVIDER, accountSlotId } as const;
      await accounts.createAccount(pair);
      const { credentials } = await accounts.getPairHandle(pair);
      await credentials.modify(PROVIDER, async () => ({
        type: 'oauth',
        access: `FAKE-access-of-${accountSlotId}`,
        refresh: 'FAKE-refresh',
        expires: Date.now() + 60 * 60_000,
        accountId: accountSlotId,
      }));
    }
    intact = readFileSync(join(dataRoot, DAMAGED, 'account.json'), 'utf8');
    writeFileSync(join(dataRoot, DAMAGED, 'account.json'), '{"broken":true}\n');
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.mocked(fileWorkerVault).mockReset();
    await shutdownFileWorker();
    await fixture.close();
  });

  it('gives each account its turn, off the main thread, and ends with Core', async () => {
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

  /** The storage makes the next write of this kind. Its answer is lost, and Core cannot read the end. */
  const loseStorage = async (
    write: 'advanceVaultReferenceOffMain' | 'revokeVaultReferenceOffMain'
  ) => {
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
    // It was stored, so nobody gets the old one, and the next use after an unlock has it.
    await expect(credentials.read(PROVIDER)).rejects.toMatchObject({
      code: 'vault_unlock_required',
    });
    await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
    expect(await credentials.read(PROVIDER)).toMatchObject({ access: 'FAKE-refreshed' });
  });

  // The anchors are A-VLT-7 and A-VLT-15 in docs/core/vault.md.
  it.each(['store', 'rotate'] as const)(
    'names the unlock after a credential is made with %s and its files cannot follow',
    async (kind) => {
      const accountSlotId = kind === 'store' ? 'd-new' : 'b-first';
      const pair = { subscriptionProviderId: PROVIDER, accountSlotId } as const;
      const accounts = gateway.providerSubscriptionAccountManager;
      const damaged = join(fixture.dataRoot, DAMAGED, 'account.json');
      writeFileSync(damaged, intact);
      if (kind === 'store') {
        await accounts.createAccount(pair);
      }
      const { credentials } = await accounts.getPairHandle(pair);
      const { fileWorkerVault: ask } = await vi.importActual<
        typeof import('../storage/file-worker-client.js')
      >('../storage/file-worker-client.js');
      vi.mocked(fileWorkerVault).mockImplementation(async (request, secrets) => {
        if (request.kind !== 'publish') return ask(request, secrets);
        throw new FileWorkerError('recovery_required', 'The file cannot be written.');
      });
      const waits = { code: 'vault_unlock_required' };
      const change = credentials.modify(PROVIDER, async () => ({
        type: 'oauth',
        access: 'FAKE-new',
        refresh: 'FAKE-refresh',
        expires: Date.now() + 60 * 60_000,
        accountId: accountSlotId,
      }));
      await expect(change).rejects.toMatchObject(waits);
      vi.mocked(fileWorkerVault).mockReset();
      const changes = (await listServerAuditEvents(fixture.dataRoot, CORE_CALLER)).filter(
        ({ action, resource }) =>
          action === `provider_subscription.credential.${kind}` && resource?.endsWith(accountSlotId)
      );
      expect(changes).toMatchObject([{ outcome: 'succeeded' }]);
      await expect(credentials.read(PROVIDER)).rejects.toMatchObject(waits);
      await expect(credentials.list()).rejects.toMatchObject(waits);
      // The list says the same as the account itself, and every other account stays as it was.
      const listed = async () =>
        Object.fromEntries(
          (await accounts.listAccounts(PROVIDER)).map((account) => [account.accountSlotId, account])
        );
      const supplied = async () =>
        (await gateway.observeSupply()).subscriptionAccounts.gatewayUnavailableReason(pair);
      expect(await supplied()).toBe('subscription_vault_unavailable');
      const { [accountSlotId]: waiting, ...others } = await listed();
      expect(waiting).toMatchObject({
        status: 'unavailable',
        message: expect.stringContaining('unlocked again'),
      });
      expect(await accounts.getStatus(pair)).toEqual(waiting);
      expect(Object.values(others)).toContainEqual(
        expect.objectContaining({ status: 'logged_in' })
      );
      await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
      expect(await credentials.read(PROVIDER)).toMatchObject({ access: 'FAKE-new' });
      expect(await accounts.getStatus(pair)).toMatchObject({ status: 'logged_in' });
      expect(await supplied()).toBeNull();
      const { [accountSlotId]: usable, ...unchanged } = await listed();
      expect(usable).toMatchObject({ status: 'logged_in' });
      expect(unchanged).toEqual(others);
      expect(await credentials.list()).toHaveLength(1);
      // An account that contradicts itself is no waiting one, so it still closes the list.
      writeFileSync(damaged, '{"broken":true}\n');
      await expect(accounts.listAccounts(PROVIDER)).rejects.toMatchObject({
        code: 'provider_subscription_persistence_failed',
      });
    }
  );

  // The anchor is A-VLT-13 in docs/core/vault.md.
  it.each(['file', 'record'] as const)(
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
      if (step === 'file') {
        const { fileWorkerVault: ask } = await vi.importActual<
          typeof import('../storage/file-worker-client.js')
        >('../storage/file-worker-client.js');
        vi.mocked(fileWorkerVault).mockImplementation(async (request, secrets) => {
          if (request.kind !== 'erase') return ask(request, secrets);
          throw new FileWorkerError('recovery_required', 'The file is still there.');
        });
        await accounts.deleteAccount(pair);
        vi.mocked(fileWorkerVault).mockReset();
      } else {
        await loseStorage('revokeVaultReferenceOffMain');
        await expect(accounts.deleteAccount(pair)).rejects.toMatchObject({
          code: 'recovery_required',
        });
        expect(ended).toHaveLength(1);
        // The same request completes the removal.
        await accounts.deleteAccount(pair);
      }
      expect(new Set(ended).size).toBe(1);
      await expect(accounts.getPairHandle(pair)).rejects.toMatchObject({
        code: 'provider_subscription_account_not_found',
      });
      await vault.unlock({ masterKey: Buffer.alloc(32, 7) });
      const revoked = (await vault.backend().listReferences()).filter((one) => one.revoked);
      expect(revoked.map(({ referenceId }) => referenceId)).toEqual([ended[0]]);
    }
  );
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
