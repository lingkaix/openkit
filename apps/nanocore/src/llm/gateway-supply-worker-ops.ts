import {
  type ProviderSubscriptionAccountSlotId,
  ProviderSubscriptionAccountSlotIdSchema,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from '@openkit/config-schema';
import { VaultBackendError, type VaultReferenceInventoryEntry } from '../vault/vault-backend.js';
import { observeEncryptedFileVaultReferencesReadOnly } from '../vault/vault-encrypted-file-backend.js';
import {
  type ProviderSubscriptionAccountPair,
  readProviderSubscriptionAccountRecordFromDisk,
  sameSubscriptionAccountPair,
} from './provider-subscription-account-record.js';

/** Subscription provider and account-slot pair observed off Main. */
export interface GatewaySupplySubscriptionPairInput {
  readonly subscriptionProviderId: SubscriptionProviderId;
  readonly accountSlotId: ProviderSubscriptionAccountSlotId;
}

/** Off-Main file-worker input for Gateway Vault and subscription supply observation. */
export interface ObserveGatewaySupplyWorkerInput {
  readonly dataRoot: string;
  readonly vaultStoreDir: string;
  readonly vaultMasterKey: Uint8Array;
  readonly vaultReferenceIds: readonly string[];
  readonly subscriptionPairs: readonly GatewaySupplySubscriptionPairInput[];
  readonly nowIso?: string | undefined;
}

/** Minimal redacted availability projection returned to Main after off-Main verification. */
export interface FileWorkerGatewaySupplyObservation {
  readonly providerCredentials: Readonly<Record<string, { readonly hasCurrentVersion: boolean }>>;
  readonly subscriptionUnavailableReasons: Readonly<Record<string, string | null>>;
}

function isUsableServerApiKeyEntry(
  entry: VaultReferenceInventoryEntry | undefined,
  referenceId: string
): entry is VaultReferenceInventoryEntry {
  return Boolean(
    entry &&
      entry.referenceId === referenceId &&
      !entry.revoked &&
      entry.ownerScope === 'server' &&
      entry.workspaceId === undefined &&
      entry.userId === undefined &&
      entry.providerSubscriptionAccount === undefined
  );
}

function subscriptionPairReasonKey(pair: ProviderSubscriptionAccountPair): string {
  return `${pair.subscriptionProviderId}:${pair.accountSlotId}`;
}

function subscriptionReasonForError(error: unknown): string {
  if (
    error instanceof VaultBackendError &&
    (error.code === 'vault-locked' || error.code === 'backend-unavailable')
  ) {
    return 'subscription_vault_unavailable';
  }
  return 'subscription_account_integrity_unavailable';
}

/**
 * Authenticates Vault references and provider-subscription account files inside the shared
 * off-Main file worker and returns only the redacted availability projection needed by Gateway
 * and Diagnostics. Always zeroizes `input.vaultMasterKey` before returning.
 */
export function observeGatewaySupplyInWorker(
  input: ObserveGatewaySupplyWorkerInput
): FileWorkerGatewaySupplyObservation {
  const providerCredentials: Record<string, { readonly hasCurrentVersion: boolean }> = {};
  const subscriptionUnavailableReasons: Record<string, string | null> = {};
  const now = input.nowIso ? () => input.nowIso! : undefined;

  try {
    const uniqueRefIds = [...new Set(input.vaultReferenceIds)];
    const uniquePairs = new Map<string, ProviderSubscriptionAccountPair>();
    for (const pair of input.subscriptionPairs) {
      const providerId = SubscriptionProviderIdSchema.safeParse(pair.subscriptionProviderId);
      const slotId = ProviderSubscriptionAccountSlotIdSchema.safeParse(pair.accountSlotId);
      if (!providerId.success || !slotId.success) {
        subscriptionUnavailableReasons[subscriptionPairReasonKey(pair)] =
          'subscription_account_integrity_unavailable';
        continue;
      }
      const exactPair: ProviderSubscriptionAccountPair = {
        subscriptionProviderId: providerId.data,
        accountSlotId: slotId.data,
      };
      uniquePairs.set(subscriptionPairReasonKey(exactPair), exactPair);
    }

    let fullInventory: VaultReferenceInventoryEntry[] | null = null;
    if (uniquePairs.size > 0) {
      let inventoryFailureReason: string | null = null;
      try {
        fullInventory = observeEncryptedFileVaultReferencesReadOnly({
          storeDir: input.vaultStoreDir,
          masterKey: input.vaultMasterKey,
          ...(now ? { now } : {}),
        });
      } catch (error) {
        inventoryFailureReason = subscriptionReasonForError(error);
      }

      for (const [key, exactPair] of uniquePairs) {
        if (!fullInventory) {
          subscriptionUnavailableReasons[key] =
            inventoryFailureReason ?? 'subscription_vault_unavailable';
          continue;
        }
        try {
          const record = readProviderSubscriptionAccountRecordFromDisk(input.dataRoot, exactPair);
          const entries = fullInventory.filter((entry) =>
            sameSubscriptionAccountPair(entry.providerSubscriptionAccount, exactPair)
          );
          const live = entries.filter((entry) => !entry.revoked);
          if (!record) {
            subscriptionUnavailableReasons[key] =
              live.length > 0
                ? 'subscription_account_integrity_unavailable'
                : 'subscription_account_absent';
            continue;
          }
          if (!record.vaultReferenceId) {
            subscriptionUnavailableReasons[key] =
              live.length > 0
                ? 'subscription_account_integrity_unavailable'
                : 'subscription_account_logged_out';
            continue;
          }
          const currentLive = live.filter((entry) => entry.referenceId === record.vaultReferenceId);
          subscriptionUnavailableReasons[key] =
            currentLive.length === 1 && live.length === 1
              ? null
              : 'subscription_account_integrity_unavailable';
        } catch (error) {
          subscriptionUnavailableReasons[key] = subscriptionReasonForError(error);
        }
      }
    }

    if (fullInventory) {
      const byId = new Map(fullInventory.map((entry) => [entry.referenceId, entry]));
      for (const referenceId of uniqueRefIds) {
        const entry = byId.get(referenceId);
        if (isUsableServerApiKeyEntry(entry, referenceId)) {
          providerCredentials[referenceId] = { hasCurrentVersion: entry.currentVersion >= 1 };
        }
      }
    } else {
      for (const referenceId of uniqueRefIds) {
        try {
          const entries = observeEncryptedFileVaultReferencesReadOnly({
            storeDir: input.vaultStoreDir,
            masterKey: input.vaultMasterKey,
            ...(now ? { now } : {}),
            filter: { ownerScope: 'server', referenceId },
          });
          const entry = entries.find((candidate) => candidate.referenceId === referenceId);
          if (isUsableServerApiKeyEntry(entry, referenceId)) {
            providerCredentials[referenceId] = { hasCurrentVersion: entry.currentVersion >= 1 };
          }
        } catch {
          // Missing, locked, or invalid Vault entries stay unavailable.
        }
      }
    }

    return {
      providerCredentials,
      subscriptionUnavailableReasons,
    };
  } finally {
    input.vaultMasterKey.fill(0);
  }
}
