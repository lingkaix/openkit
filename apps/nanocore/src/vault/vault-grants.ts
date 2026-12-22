import type { CoreDb } from '../storage/db.js';
import type {
  CreateVaultGrantInput,
  NarrowVaultGrantConstraints,
  RevokeVaultGrantInput,
  VaultGrantRecord,
} from '../storage/vault-native-codecs.js';
import {
  createVaultGrantOffMain,
  narrowVaultGrantOffMain,
  revokeVaultGrantOffMain,
} from './vault-storage.js';

export {
  type CreateVaultGrantInput,
  getVaultGrant,
  listExportableWorkspaceVaultGrants,
  listVaultGrants,
  type NarrowVaultGrantConstraints,
  type RevokeVaultGrantInput,
  VaultGrantNarrowingError,
  type VaultGrantRecord,
} from '../storage/vault-native-codecs.js';

type DataRootOwner = Pick<CoreDb, 'dataRoot'>;

/**
 * Replaces a current grant with a strictly narrower grant in one off-Main transaction.
 * Bindings stay on the revoked original until their owner explicitly changes them.
 */
export async function narrowVaultGrant(
  coreDb: DataRootOwner,
  input: {
    readonly grantId: string;
    readonly replacementGrantId: string;
    readonly constraints: NarrowVaultGrantConstraints;
    readonly now?: () => string;
  }
): Promise<{ revokedGrant: VaultGrantRecord; grant: VaultGrantRecord }> {
  return narrowVaultGrantOffMain(coreDb.dataRoot, input);
}

/**
 * Creates one non-secret vault grant idempotently.
 */
export async function createVaultGrant(
  coreDb: DataRootOwner,
  input: CreateVaultGrantInput
): Promise<VaultGrantRecord> {
  return createVaultGrantOffMain(coreDb.dataRoot, input);
}

/**
 * Revokes one vault grant and projects dependent receipt reachability.
 */
export async function revokeVaultGrant(
  coreDb: DataRootOwner,
  input: RevokeVaultGrantInput
): Promise<VaultGrantRecord> {
  return revokeVaultGrantOffMain(coreDb.dataRoot, input);
}
