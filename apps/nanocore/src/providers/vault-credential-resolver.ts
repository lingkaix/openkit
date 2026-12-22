import { isEntityId } from '@openkit/protocol';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  type VaultBackend,
  VaultBackendError,
  vaultSecretMaterialToString,
} from '../vault/vault-backend.js';
import { revokeVaultReference } from '../vault/vault-references.js';
import { getVaultReferenceOffMain } from '../vault/vault-storage.js';
import { createVaultUseAuditedBackend } from '../vault/vault-use-audited-backend.js';
import type { ProviderCredentialConfigured, ProviderCredentialResolver } from './registry.js';

type VaultDataRootOwner = Pick<CoreDb, 'dataRoot'>;

/** Input used to create a vault-backed provider credential resolver. */
export interface CreateVaultProviderCredentialResolverInput {
  /** Core data root used to write non-secret vault use records off Main. */
  readonly coreDb: VaultDataRootOwner;
  /** Returns the current vault backend projection. */
  readonly vaultBackend: () => VaultBackend;
  /** Optional resolver attempted before vault references. */
  readonly fallback?: ProviderCredentialResolver;
  /** Optional deterministic clock for audited use records. */
  readonly now?: () => string;
  /** Optional deterministic use id factory for audited use records. */
  readonly createUseId?: () => string;
}

/**
 * Creates a provider credential resolver that supports audited vault references.
 *
 * @param input Database, backend factory, and optional deterministic hooks.
 * @returns Provider credential resolver for runtime provider profiles.
 */
export function createVaultProviderCredentialResolver(
  input: CreateVaultProviderCredentialResolverInput
): ProviderCredentialResolver {
  return async (secretRef, context) => {
    if (input.fallback) {
      const fallbackValue = await input.fallback(secretRef, context);

      if (fallbackValue != null) {
        return fallbackValue;
      }
    }

    const referenceId = readVaultReferenceId(secretRef);

    if (!referenceId) {
      return null;
    }

    try {
      const auditedBackend = createVaultUseAuditedBackend({
        ...context,
        backend: input.vaultBackend(),
        db: input.coreDb,
        ownerScope: 'server',
        resolvingPath: 'provider',
        ...(input.now ? { now: input.now } : {}),
        ...(input.createUseId ? { createUseId: input.createUseId } : {}),
      });

      return vaultSecretMaterialToString(await auditedBackend.resolve({ referenceId }));
    } catch (error) {
      if (error instanceof VaultBackendError) {
        throw new OpenAICompatibleProviderError(
          {
            code: error.code,
            message: error.message,
            status: error.code === 'vault-locked' ? 423 : 503,
            type: 'provider_credential_error',
          },
          { cause: error }
        );
      }

      throw error;
    }
  };
}

/**
 * Creates the live credential-presence predicate without resolving Vault material or recording use.
 *
 * @param input Dispatch's same non-Vault fallback and optional Core reference authority.
 * @returns Whether an explicit reference has a usable fallback value or active server Vault metadata.
 */
export function createProviderCredentialConfigured(input: {
  readonly coreDb?: VaultDataRootOwner;
  readonly vaultBackend?: () => VaultBackend;
  readonly fallback: (secretRef: string) => string | null;
}): ProviderCredentialConfigured {
  return (secretRef, purpose) => {
    if (!secretRef) return false;
    const fallbackValue = input.fallback(secretRef);
    if (fallbackValue != null) return Boolean(fallbackValue);
    const referenceId = readVaultReferenceId(secretRef);
    if (!referenceId) return false;
    const backend = input.vaultBackend?.();
    if (!backend || backend.health().state !== 'available') {
      return false;
    }
    try {
      const entry = backend
        .listReferences({ ownerScope: 'server', referenceId })
        .find((candidate) => candidate.referenceId === referenceId);
      if (
        !entry ||
        entry.revoked ||
        entry.ownerScope !== 'server' ||
        entry.workspaceId !== undefined ||
        entry.userId !== undefined ||
        entry.providerSubscriptionAccount !== undefined
      ) {
        return false;
      }
      return purpose === 'handover' ? entry.currentVersion >= 1 : true;
    } catch {
      return false;
    }
  };
}

/**
 * Observes live API-key presence asynchronously off Main for the configured secret references
 * and returns a pure in-memory predicate for diagnostics and catalog projections.
 */
export async function observeProviderCredentialConfiguredAsync(input: {
  readonly vaultBackend?: () => VaultBackend;
  readonly fallback: (secretRef: string) => string | null;
  readonly secretRefs: Iterable<string | undefined>;
}): Promise<ProviderCredentialConfigured> {
  const vaultPresence = new Map<string, { readonly hasCurrentVersion: boolean }>();
  const backend = input.vaultBackend?.();
  const backendAvailable = Boolean(backend && backend.health().state === 'available');
  const uniqueVaultRefs = new Set<string>();
  for (const secretRef of input.secretRefs) {
    if (!secretRef) continue;
    if (input.fallback(secretRef) != null) continue;
    const referenceId = readVaultReferenceId(secretRef);
    if (referenceId) uniqueVaultRefs.add(referenceId);
  }
  if (backendAvailable && backend && uniqueVaultRefs.size > 0) {
    for (const referenceId of uniqueVaultRefs) {
      try {
        const entries = backend.observeReferencesAsync
          ? await backend.observeReferencesAsync({ ownerScope: 'server', referenceId })
          : backend.listReferences({ ownerScope: 'server', referenceId });
        const entry = entries.find((candidate) => candidate.referenceId === referenceId);
        if (
          entry &&
          !entry.revoked &&
          entry.ownerScope === 'server' &&
          entry.workspaceId === undefined &&
          entry.userId === undefined &&
          entry.providerSubscriptionAccount === undefined
        ) {
          vaultPresence.set(referenceId, { hasCurrentVersion: entry.currentVersion >= 1 });
        }
      } catch {
        // Missing, locked, or invalid Vault entries stay unavailable.
      }
    }
  }
  return (secretRef, purpose) => {
    if (!secretRef) return false;
    const fallbackValue = input.fallback(secretRef);
    if (fallbackValue != null) return Boolean(fallbackValue);
    const referenceId = readVaultReferenceId(secretRef);
    if (!referenceId) return false;
    const observed = vaultPresence.get(referenceId);
    if (!observed) return false;
    return purpose === 'handover' ? observed.hasCurrentVersion : true;
  };
}

/**
 * Reads a vault reference id from a supported provider credential reference.
 *
 * @param secretRef Provider credential reference.
 * @returns Vault reference id when the reference uses vault://, otherwise null.
 */
export function readVaultReferenceId(secretRef: string): string | null {
  const prefix = 'vault://';

  if (!secretRef.startsWith(prefix)) {
    return null;
  }

  const referenceId = secretRef.slice(prefix.length);

  return isEntityId('vault', referenceId) ? referenceId : null;
}

/** Both activation and revocation need the exact server key, not just an active reference. */
async function matchesServerProviderKeyAsync(
  coreDb: VaultDataRootOwner,
  backend: VaultBackend,
  referenceId: string
): Promise<boolean> {
  const reference = await getVaultReferenceOffMain(
    coreDb.dataRoot,
    { ownerScope: 'server' },
    referenceId
  );
  const inventory = backend
    .listReferences({ ownerScope: 'server' })
    .find((entry) => entry.referenceId === referenceId);
  return Boolean(
    reference &&
      reference.ownerScope === 'server' &&
      reference.workspaceId === null &&
      reference.userId === null &&
      reference.status === 'active' &&
      reference.secretKind === 'provider-api-key' &&
      inventory &&
      !inventory.revoked &&
      inventory.currentVersion === reference.currentVersion &&
      inventory.backendKind === reference.backendKind &&
      reference.backendKind === backend.kind &&
      inventory.workspaceId === undefined &&
      inventory.userId === undefined &&
      inventory.providerSubscriptionAccount === undefined &&
      reference.backendLocator === `${backend.kind}://server/vault/${referenceId}`
  );
}

/**
 * Revokes one exact server key reference before its Provider profile is removed.
 * Backend material and the Core cascade are separate effects; failure requires inspection.
 *
 * @param input Existing Core and current backend dependencies.
 * @param secretRef Exact authored Vault reference; external references cannot be revoked here.
 * @throws VaultBackendError with redacted failure when authority or either effect fails.
 */
export async function revokeVaultProviderCredential(
  input: Pick<CreateVaultProviderCredentialResolverInput, 'coreDb' | 'vaultBackend'>,
  secretRef: string
): Promise<void> {
  const referenceId = readVaultReferenceId(secretRef);
  if (!referenceId)
    throw new VaultBackendError(
      'backend-unavailable',
      'Provider secret reference cannot be revoked through Vault.'
    );
  const backend = input.vaultBackend();
  const health = backend.health().state;
  if (health !== 'available')
    throw new VaultBackendError(
      health === 'locked' ? 'vault-locked' : 'backend-unavailable',
      'Vault backend is not available.'
    );
  try {
    if (!(await matchesServerProviderKeyAsync(input.coreDb, backend, referenceId))) {
      throw new Error('Vault storage requires inspection.');
    }
    backend.revoke({ referenceId });
    await revokeVaultReference(input.coreDb, { referenceId });
  } catch (cause) {
    throw new VaultBackendError(
      'backend-unavailable',
      'Vault mutation failed; inspect inventory before a new request.',
      { cause }
    );
  }
}
