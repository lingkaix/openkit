import { resolve } from 'node:path';
import type { CoreDb } from '../storage/db.js';
import type { RevokeVaultReferenceInput, VaultReferenceRecord } from './vault-native-codecs.js';
import { revokeVaultReferenceOffMain } from './vault-storage.js';

export {
  type AdvanceActiveVaultReferenceVersionInput,
  type CreateVaultReferenceInput,
  type CreateVaultReferenceResult,
  type RebindWorkspaceVaultReferenceInput,
  type RevokeVaultReferenceInput,
  type VaultReferenceRecord,
} from './vault-native-codecs.js';

type DataRootOwner = Pick<CoreDb, 'dataRoot'>;

// Save and removal share one writer per provider key across the HTTP and MCP entry points.
const providerApiKeyWrites = new Set<string>();

/** Reserve the named item until its save or the final revision-checked file removal ends. */
export function reserveProviderKeyWrite(dataRoot: string, secretRef: string): (() => void) | null {
  const key = JSON.stringify([resolve(dataRoot), secretRef]);
  if (providerApiKeyWrites.has(key)) return null;
  providerApiKeyWrites.add(key);
  return () => {
    providerApiKeyWrites.delete(key);
  };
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
