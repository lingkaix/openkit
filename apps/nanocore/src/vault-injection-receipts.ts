import type { CoreDb } from './storage/db.js';
import type {
  CreateVaultInjectionReceiptInput,
  VaultInjectionReceiptRecord,
} from './storage/vault-native-codecs.js';
import { createVaultInjectionReceiptOffMain } from './vault/vault-storage.js';

export {
  type CreateVaultInjectionReceiptInput,
  getVaultInjectionReceipt,
  listExportableVaultInjectionReceipts,
  listVaultInjectionReceipts,
  type VaultInjectionReceiptRecord,
} from './storage/vault-native-codecs.js';

/**
 * Creates one non-secret injection receipt idempotently off Main.
 */
export async function createVaultInjectionReceipt(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: CreateVaultInjectionReceiptInput
): Promise<VaultInjectionReceiptRecord> {
  return createVaultInjectionReceiptOffMain(coreDb.dataRoot, input);
}
