import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { type VaultBackend, VaultBackendError, vaultOwnerOf } from './vault-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';

/** A grant requires a current, readable value in the database of the owner. */
export async function isUsableSecret(
  backend: VaultBackend,
  reference: VaultReferenceRecord
): Promise<boolean> {
  const { referenceId, currentVersion: version } = reference;
  if (reference.status !== 'active') return false;
  try {
    await backend.check({ referenceId, version, owner: vaultOwnerOf(reference) });
    return true;
  } catch (cause) {
    if (!(cause instanceof VaultBackendError) || cause.code === 'vault-locked') throw cause;
    logRedactedErrorCause('vault_secret_unusable', cause, { code: cause.code });
    return false;
  }
}
