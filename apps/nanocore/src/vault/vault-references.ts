import type { CoreDb } from '../storage/db.js';
import type {
  AdvanceActiveVaultReferenceVersionInput,
  CreateVaultReferenceInput,
  CreateVaultReferenceResult,
  RebindWorkspaceVaultReferenceInput,
  RevokeVaultReferenceInput,
  VaultReferenceRecord,
} from '../storage/vault-native-codecs.js';
import {
  advanceVaultReferenceOffMain,
  createVaultReferenceOffMain,
  rebindWorkspaceVaultReferenceOffMain,
  revokeVaultReferenceOffMain,
} from './vault-storage.js';

export {
  type AdvanceActiveVaultReferenceVersionInput,
  type CreateVaultReferenceInput,
  type CreateVaultReferenceResult,
  getVaultReference,
  type ImportUnboundWorkspaceVaultReferenceInput,
  listUserVaultReferences,
  listVaultReferences,
  listWorkspaceVaultReferences,
  type RebindWorkspaceVaultReferenceInput,
  type RevokeVaultReferenceInput,
  type VaultReferenceRecord,
} from '../storage/vault-native-codecs.js';

type DataRootOwner = Pick<CoreDb, 'dataRoot'>;

/**
 * Creates one non-secret vault reference idempotently.
 */
export async function createVaultReference(
  coreDb: DataRootOwner,
  input: CreateVaultReferenceInput
): Promise<VaultReferenceRecord> {
  return (await createVaultReferenceWithInsertEvidence(coreDb, input)).reference;
}

/**
 * Creates one non-secret vault reference and reports whether this call inserted it.
 */
export async function createVaultReferenceWithInsertEvidence(
  coreDb: DataRootOwner,
  input: CreateVaultReferenceInput
): Promise<CreateVaultReferenceResult> {
  return createVaultReferenceOffMain(coreDb.dataRoot, input);
}

/**
 * Advances an active vault reference by exactly one material version.
 */
export async function advanceActiveVaultReferenceVersion(
  coreDb: DataRootOwner,
  input: AdvanceActiveVaultReferenceVersionInput
): Promise<VaultReferenceRecord> {
  return advanceVaultReferenceOffMain(coreDb.dataRoot, input);
}

/**
 * Revokes one vault reference, dependent grants and the corresponding receipt use.
 */
export async function revokeVaultReference(
  coreDb: DataRootOwner,
  input: RevokeVaultReferenceInput
): Promise<VaultReferenceRecord> {
  return revokeVaultReferenceOffMain(coreDb.dataRoot, input);
}

/**
 * Marks one imported workspace vault reference as rebound to local secret material.
 */
export async function rebindWorkspaceVaultReference(
  coreDb: DataRootOwner,
  input: RebindWorkspaceVaultReferenceInput
): Promise<VaultReferenceRecord> {
  return rebindWorkspaceVaultReferenceOffMain(coreDb.dataRoot, input);
}
