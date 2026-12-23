import { describe, expect, it, vi } from 'vitest';

import {
  assertVaultEntryMetadata,
  createLockedVaultBackend,
  VaultBackendError,
} from './vault-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';

describe('vault backend boundary', () => {
  it('reports locked health without blocking NanoCore boot', () => {
    const backend = createLockedVaultBackend({
      diagnostic: 'No unlock source is configured.',
      kind: 'encrypted-file',
    });

    expect(backend.health()).toEqual({
      diagnostic: 'No unlock source is configured.',
      kind: 'encrypted-file',
      state: 'locked',
    });
  });

  it('fails locked operations with typed redacted errors', async () => {
    const backend = createLockedVaultBackend({
      diagnostic: 'No unlock source is configured.',
      kind: 'encrypted-file',
    });
    const material = 'live_secret_value';
    const referenceId = 'vault_00000000-0000-78b6-b4ac-a24bcc5d78a3';
    const metadata = { ownerScope: 'server' } as const;
    const commit = vi.fn();
    for (const use of [
      () => backend.resolve({ referenceId }),
      () => backend.store({ referenceId, material, metadata }, commit),
      () =>
        backend.rotate({ reference: { referenceId } as VaultReferenceRecord, material }, commit),
      () => backend.listReferences(),
      async () => backend.knownReferences(),
    ]) {
      const error = await use().then(
        () => null,
        (failure: unknown) => failure
      );
      expect(error).toBeInstanceOf(VaultBackendError);
      expect(error).toMatchObject({ code: 'vault-locked' });
      expect(String(error)).not.toContain(material);
    }
    expect(commit).not.toHaveBeenCalled();
    // A withdrawal is decided without the files. The next unlock erases the material.
    await expect(backend.erase({ referenceId })).resolves.toBeUndefined();
  });

  it.each([
    { accountSlotId: 'a', boundary: 'lowercase first character' },
    { accountSlotId: '0', boundary: 'numeric first character' },
    { accountSlotId: `a${'_'.repeat(63)}`, boundary: '64-character maximum' },
  ])('accepts the provider account slot $boundary boundary', ({ accountSlotId }) => {
    expect(() =>
      assertVaultEntryMetadata({
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId,
          subscriptionProviderId: 'openai-codex',
        },
      } as never)
    ).not.toThrow();
  });

  it.each([
    { accountSlotId: '_slot', boundary: 'underscore first character' },
    { accountSlotId: '-slot', boundary: 'hyphen first character' },
    { accountSlotId: `a${'_'.repeat(64)}`, boundary: '65-character overflow' },
  ])('rejects the provider account slot $boundary boundary', ({ accountSlotId }) => {
    expect(() =>
      assertVaultEntryMetadata({
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId,
          subscriptionProviderId: 'openai-codex',
        },
      } as never)
    ).toThrow('backend-unavailable');
  });

  it('strictly validates provider-subscription inventory metadata', () => {
    expect(() =>
      assertVaultEntryMetadata({
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
          subscriptionProviderId: 'openai-codex',
        },
      } as never)
    ).not.toThrow();

    for (const metadata of [
      {
        ownerScope: 'workspace',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
          subscriptionProviderId: 'openai-codex',
        },
      },
      {
        ownerScope: 'user',
        userId: 'usr_00000000-0000-7e68-be9b-ac7521cb7be0',
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
          subscriptionProviderId: 'xai',
        },
      },
      {
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId: 'Slot.Invalid',
          subscriptionProviderId: 'openai-codex',
        },
      },
      {
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
          subscriptionProviderId: 'unsupported',
        },
      },
      {
        ownerScope: 'server',
        providerSubscriptionAccount: {
          subscriptionProviderId: 'xai',
        },
      },
      {
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
        },
      },
      {
        ownerScope: 'server',
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
          extra: true,
          subscriptionProviderId: 'xai',
        },
      },
      {
        ownerScope: 'server',
        extra: true,
        providerSubscriptionAccount: {
          accountSlotId: 'slot_1',
          subscriptionProviderId: 'xai',
        },
      },
    ]) {
      expect(() => assertVaultEntryMetadata(metadata as never)).toThrow('backend-unavailable');
    }
  });
});
