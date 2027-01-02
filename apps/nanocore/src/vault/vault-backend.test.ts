import { randomBytes } from 'node:crypto';
import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { createVaultReferenceOffMain, listVaultReferencesOffMain } from './vault-storage.js';
import { createVaultUnlockState } from './vault-unlock-state.js';

describe('Vault boundary', () => {
  it('refuses locked operations without storing or disclosing a value', async () => {
    const backend = createVaultUnlockState({ dataRoot: 'unused' }).backend();
    expect(backend.health().state).toBe('locked');
    const referenceId = 'vault_00000000-0000-78b6-b4ac-a24bcc5d78a3';
    const commit = vi.fn();
    for (const action of [
      () => backend.resolve({ referenceId }),
      () =>
        backend.store(
          { referenceId, metadata: { ownerScope: 'server' }, material: 'fixture' },
          commit
        ),
      () => backend.listReferences(),
      async () => backend.knownSecrets(),
    ]) {
      await expect(action()).rejects.toMatchObject({ code: 'vault-locked' });
    }
    expect(commit).not.toHaveBeenCalled();
  });

  /** Opens a Vault, with one store of a provider account and the list of the Server secrets. */
  async function openVault() {
    const fixture = await createLocalWorkspaceFixture();
    onTestFinished(() => fixture.close());
    const { dataRoot } = fixture;
    const vault = createVaultUnlockState({ dataRoot });
    await vault.unlock({ masterKey: randomBytes(32) });
    const owner = { ownerScope: 'server' as const };
    return {
      stored: () => listVaultReferencesOffMain(dataRoot, owner),
      storeAccount: (account: Record<string, unknown>) => {
        const referenceId = allocateEntityId('vault');
        const metadata = { ...owner, providerSubscriptionAccount: account as never };
        return vault
          .backend()
          .store({ referenceId, metadata, material: 'fixture' }, async (_version, sealed) => {
            const created = await createVaultReferenceOffMain(dataRoot, {
              ...owner,
              referenceId,
              actor: { kind: 'system', id: 'core', responsibleUserId: null },
              displayName: 'Provider account',
              secretKind: 'provider-subscription-oauth',
              sealed,
            });
            return created.reference;
          });
      },
    };
  }

  /** The store refuses this account at validation, and no secret exists after it. */
  async function expectRefused(account: Record<string, unknown>) {
    const { stored, storeAccount } = await openVault();
    const error = await storeAccount(account).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error, JSON.stringify(account)).toMatchObject({
      commit: 'not-committed',
      diagnostic: { stage: 'validate' },
    });
    expect(await stored()).toEqual([]);
  }

  const provider = { subscriptionProviderId: 'openai-codex' };

  it.each([
    { accountSlotId: 'a', boundary: 'lowercase first character' },
    { accountSlotId: '0', boundary: 'numeric first character' },
    { accountSlotId: `a${'_'.repeat(63)}`, boundary: '64-character maximum' },
  ])('accepts the provider account slot $boundary boundary', async ({ accountSlotId }) => {
    const { stored, storeAccount } = await openVault();
    await storeAccount({ ...provider, accountSlotId });
    expect(await stored()).toHaveLength(1);
  });

  it.each([
    { accountSlotId: '_slot', boundary: 'underscore first character' },
    { accountSlotId: '-slot', boundary: 'hyphen first character' },
    { accountSlotId: `a${'_'.repeat(64)}`, boundary: '65-character overflow' },
  ])('rejects the provider account slot $boundary boundary', async ({ accountSlotId }) => {
    await expectRefused({ ...provider, accountSlotId });
  });

  it('strictly validates provider-subscription inventory metadata', async () => {
    await expectRefused({ ...provider, accountSlotId: 'Slot.Invalid' });
    await expectRefused({ accountSlotId: 'slot_1', subscriptionProviderId: 'unsupported' });
    await expectRefused({ subscriptionProviderId: 'xai' });
    await expectRefused({ accountSlotId: 'slot_1' });
    await expectRefused({ accountSlotId: 'slot_1', subscriptionProviderId: 'xai', extra: true });
  });
});
