import { lstatSync, realpathSync } from 'node:fs';

import { VaultBackendError } from './vault-backend.js';

/** Required permission bits for encrypted-file vault store directories. */
const REQUIRED_STORE_DIRECTORY_MODE = 0o700;

/**
 * Validates one existing owner-only encrypted-file Vault directory.
 *
 * @param directoryPath Existing directory path.
 * @returns Canonical directory path.
 * @throws VaultBackendError when the path is a symlink, wrong node type, or not mode 0700.
 */
export function assertEncryptedFileVaultDirectory(directoryPath: string): string {
  try {
    const stats = lstatSync(directoryPath);

    if (
      stats.isSymbolicLink() ||
      !stats.isDirectory() ||
      (stats.mode & 0o777) !== REQUIRED_STORE_DIRECTORY_MODE
    ) {
      throw invalidStoreDirectoryError('Vault directory is not an owner-only regular directory.');
    }

    return realpathSync(directoryPath);
  } catch (error) {
    if (error instanceof VaultBackendError) {
      throw error;
    }
    throw invalidStoreDirectoryError('Vault directory could not be validated securely.', {
      cause: error,
    });
  }
}
function invalidStoreDirectoryError(message: string, options?: ErrorOptions): VaultBackendError {
  return new VaultBackendError('backend-unavailable', message, options);
}
