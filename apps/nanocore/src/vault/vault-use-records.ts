import type {
  CreateVaultUseRecordInput,
  VaultUseDb,
  VaultUseRecord,
} from '../storage/vault-native-codecs.js';
import { createVaultUseRecordOffMain } from './vault-storage.js';

export {
  type CreateVaultUseRecordInput,
  getVaultUseRecord,
  listExportableWorkspaceVaultUseRecords,
  listVaultUseRecords,
  type VaultUseRecord,
} from '../storage/vault-native-codecs.js';

/**
 * Creates one non-secret vault use record idempotently off Main.
 */
export async function createVaultUseRecord(
  db: Pick<VaultUseDb, 'dataRoot'>,
  input: CreateVaultUseRecordInput
): Promise<VaultUseRecord> {
  return createVaultUseRecordOffMain(db.dataRoot, input);
}
