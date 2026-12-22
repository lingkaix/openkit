import type { CoreDb } from './storage/db.js';
import type {
  CreateVaultInjectionPlanInput,
  VaultInjectionPlanRecord,
} from './storage/vault-native-codecs.js';
import { createVaultInjectionPlanOffMain } from './vault/vault-storage.js';

export {
  type CreateVaultInjectionPlanInput,
  getVaultInjectionPlan,
  listExportableVaultInjectionPlans,
  listVaultInjectionPlans,
  type VaultInjectionPlanRecord,
} from './storage/vault-native-codecs.js';

/**
 * Creates one non-secret injection plan idempotently off Main.
 */
export async function createVaultInjectionPlan(
  coreDb: Pick<CoreDb, 'dataRoot'>,
  input: CreateVaultInjectionPlanInput
): Promise<VaultInjectionPlanRecord> {
  return createVaultInjectionPlanOffMain(coreDb.dataRoot, input);
}
