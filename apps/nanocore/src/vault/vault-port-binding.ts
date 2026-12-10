import { OperationError, WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-client.js';
import type { CoreDb } from '../storage/db.js';
import { performCredentialHelperUse } from './credential-helper-use.js';
import { selectHarnessLogin } from './login-selection.js';
import { type VaultBackend, VaultBackendError } from './vault-backend.js';
import {
  createVaultGrant,
  narrowVaultGrant,
  revokeVaultGrant,
  VaultGrantNarrowingError,
} from './vault-grants.js';
import { bindVaultPort, type VaultPort, type VaultRefusalCode } from './vault-port.js';

/** Composition wiring inputs for NanoCore's production P10 `VaultPort`. */
export interface ProductionVaultPortOptions {
  readonly coreDb: CoreDb;
  readonly backend: VaultBackend;
}

function classifyVaultError(error: unknown): {
  readonly status: 'refused-before-post' | 'unknown-after-post';
  readonly code: VaultRefusalCode;
  readonly message: string;
} {
  if (error instanceof ControlStoreWorkerError) {
    return {
      status: error.commit === 'unknown' ? 'unknown-after-post' : 'refused-before-post',
      code: 'recovery_required',
      message: error.message,
    };
  }
  if (error instanceof VaultBackendError) {
    switch (error.code) {
      case 'vault-locked':
        return { status: 'refused-before-post', code: 'vault_locked', message: error.message };
      case 'reference-not-found':
        return {
          status: 'refused-before-post',
          code: 'reference_not_found',
          message: error.message,
        };
      case 'reference-revoked':
        return {
          status: 'refused-before-post',
          code: 'reference_revoked',
          message: error.message,
        };
      case 'version-expired':
        return { status: 'refused-before-post', code: 'version_expired', message: error.message };
      case 'backend-unavailable':
        return {
          status: 'refused-before-post',
          code: 'backend_unavailable',
          message: error.message,
        };
    }
  }
  if (error instanceof VaultGrantNarrowingError) {
    return {
      status: 'refused-before-post',
      code: 'grant_narrowing_invalid',
      message: error.message,
    };
  }
  if (error instanceof OperationError) {
    if (error.code === WORKSPACE_ACCESS_DENIED.code || error.status === 403) {
      return { status: 'refused-before-post', code: 'authority_denied', message: error.message };
    }
    if (error.code === 'recovery_required') {
      return { status: 'refused-before-post', code: 'recovery_required', message: error.message };
    }
  }
  const message = error instanceof Error ? error.message : 'Vault operation failed.';
  if (message.toLowerCase().includes('not exist') || message.toLowerCase().includes('not found')) {
    return { status: 'refused-before-post', code: 'grant_not_found', message };
  }
  return { status: 'refused-before-post', code: 'backend_unavailable', message };
}

/** Creates the production P10 `VaultPort` bound to `VaultBackend`, grant records, and protected helper use. */
export function createProductionVaultPort(options: ProductionVaultPortOptions): VaultPort {
  return bindVaultPort({
    health: () => options.backend.health(),
    store: (input) => options.backend.store(input),
    rotate: (input) => options.backend.rotate(input),
    revoke: (input) => options.backend.revoke(input),
    listReferences: (input) => options.backend.listReferences(input),
    createGrant: (input) => createVaultGrant(options.coreDb, input),
    narrowGrant: (input) => narrowVaultGrant(options.coreDb, input),
    revokeGrant: (input) => revokeVaultGrant(options.coreDb, input),
    performProtectedUse: (effectInput, command, attemptId) =>
      performCredentialHelperUse(effectInput, options.backend, command, attemptId),
    selectLogin: (input) => selectHarnessLogin(input),
    classifyFailure: classifyVaultError,
  });
}
