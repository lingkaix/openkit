import type {
  createEncryptedFileVaultBackend,
  VaultPrepareInput,
} from '../vault/vault-encrypted-file-backend.js';

type VaultFiles = ReturnType<typeof createEncryptedFileVaultBackend>;

/** Stores a new secret in the Vault files, as Core does it around its commit. */
export function storeSecret(files: VaultFiles, input: Omit<VaultPrepareInput, 'committedVersion'>) {
  const version = files.prepare({ ...input, committedVersion: 0 });
  return files.publish({ referenceId: input.referenceId, version });
}

/** Gives a stored secret its next version, as Core does it around its commit. */
export function rotateSecret(
  files: VaultFiles,
  { referenceId, material }: Pick<VaultPrepareInput, 'referenceId' | 'material'>
) {
  const [known] = files.listReferences({ referenceId });
  if (!known) throw new Error('The secret is not in the files.');
  const { ownerScope, workspaceId, userId, currentVersion } = known;
  const metadata = {
    ownerScope,
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(userId === undefined ? {} : { userId }),
  };
  const version = files.prepare({
    referenceId,
    material,
    metadata,
    committedVersion: currentVersion,
  });
  return files.publish({ referenceId, version });
}
