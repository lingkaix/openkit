import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import {
  type VaultBackend,
  VaultBackendError,
  VaultUnlockRequiredError,
  vaultOwnerOf,
} from './vault-backend.js';
import type { VaultReferenceRecord } from './vault-references.js';

/**
 * Whether a new grant can give a secret: Core has the active reference, and the files hold exactly the
 * version that Core stored, for its owner. Every place that gives a grant asks this.
 *
 * @throws OperationError `vault_unlock_required` when the secret was changed and only the next unlock
 * makes it usable, and VaultBackendError while the Vault is locked.
 */
export async function isUsableSecret(
  backend: VaultBackend,
  reference: VaultReferenceRecord
): Promise<boolean> {
  const { referenceId, currentVersion: version, workspaceId, userId } = reference;
  const owner = workspaceId ? `workspace/${workspaceId}` : userId ? `user/${userId}` : 'server';
  const locator = `${backend.kind}://${owner}/vault/${referenceId}`;
  if (
    reference.status !== 'active' ||
    reference.backendKind !== backend.kind ||
    // The reference of a Login can be without a locator.
    (reference.backendLocator !== locator && !(userId && reference.backendLocator === null))
  )
    return false;
  try {
    await backend.check({ referenceId, version, owner: vaultOwnerOf(reference) });
    return true;
  } catch (cause) {
    if (!(cause instanceof VaultBackendError) || cause.code === 'vault-locked') throw cause;
    if (cause.code === 'unlock-required') throw new VaultUnlockRequiredError({ cause });
    logRedactedErrorCause('vault_secret_unusable', cause, { code: cause.code });
    return false;
  }
}
