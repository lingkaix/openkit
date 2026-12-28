import { isEntityId } from '@openkit/protocol';
import { OpenAICompatibleProviderError } from '../llm/openai-compatible-client.js';
import type { CoreDb } from '../storage/db.js';
import {
  isUnknownVaultEnd,
  type VaultBackend,
  VaultBackendError,
  VaultChangeUnknownError,
} from '../vault/vault-backend.js';
import { claimVaultValue, VaultClaimError } from '../vault/vault-claim.js';
import {
  checkProviderKeyForRemoval,
  checkServerProviderVaultEligibilityOffMain,
  revokeVaultReferenceOffMain,
  wholeRestorePending,
} from '../vault/vault-storage.js';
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
      if (await wholeRestorePending(input.coreDb.dataRoot)) {
        throw new OpenAICompatibleProviderError({
          code: 'restore-confirmation-required',
          message: 'Confirm the restored deployment settings before using a model provider.',
          status: 409,
          type: 'provider_credential_error',
        });
      }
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
      const claimed = await claimVaultValue({
        dataRoot: input.coreDb.dataRoot,
        backend: input.vaultBackend(),
        owner: { ownerScope: 'server' },
        referenceId,
        resolvingPath: 'provider',
        ...(context?.actor ? { actor: context.actor } : {}),
        ...(context?.consumerWorkspaceId
          ? { consumerWorkspaceId: context.consumerWorkspaceId }
          : {}),
        ...(context?.launchId ? { launchId: context.launchId } : {}),
        ...(context?.capabilityCallId ? { capabilityCallId: context.capabilityCallId } : {}),
        ...(context?.destination ? { destination: context.destination } : {}),
        ...(input.now ? { now: input.now } : {}),
        ...(input.createUseId ? { createUseId: input.createUseId } : {}),
      });
      try {
        return claimed.value.toString('utf8');
      } finally {
        claimed.value.fill(0);
      }
    } catch (error) {
      if (error instanceof VaultClaimError) {
        const backendError = error.toBackendError();
        const code = backendError?.code ?? error.refusalCode;
        throw new OpenAICompatibleProviderError(
          {
            code,
            message: error.message,
            status: code === 'vault-locked' ? 423 : 503,
            type: 'provider_credential_error',
          },
          { cause: error }
        );
      }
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

/** Non-secret result of checking live authority for one provider credential reference. */
export type ProviderCredentialAuthorityResult =
  | { readonly authorized: true }
  | {
      readonly authorized: false;
      readonly code:
        | 'vault-locked'
        | 'backend-unavailable'
        | 'reference-not-found'
        | 'reference-revoked'
        | 'reference-expired'
        | 'field-invalid'
        | 'field-type-unsupported'
        | 'destination-mismatch'
        | 'restore-confirmation-required';
    };

/** Optional non-secret context passed when checking live provider credential authority. */
export interface ProviderCredentialAuthorityContext {
  /** Normalized provider origin (`https://host[:port]`) checked against item destination lists. */
  readonly destination?: string | undefined;
}

/** Checks live provider credential authority without decrypting material or recording a VaultUse. */
export type ProviderCredentialAuthorityChecker = (
  secretRef: string,
  context?: ProviderCredentialAuthorityContext
) => Promise<ProviderCredentialAuthorityResult>;

/** Input used to create an uncached, non-decrypting provider credential authority checker. */
export interface CreateProviderCredentialAuthorityCheckerInput {
  /** Core data root used to read server Vault reference status off Main. */
  readonly coreDb: VaultDataRootOwner;
  /** Returns the current vault backend projection. */
  readonly vaultBackend: () => VaultBackend;
  /** Same non-Vault fallback resolver used by dispatch (for example env: references). */
  readonly fallback?: (secretRef: string) => string | null | Promise<string | null>;
  /** Optional deterministic clock for item expiry checks. */
  readonly now?: () => string;
}

/**
 * Checks live authority for one provider credential reference without caching, decrypting, or writing a VaultUse row.
 * Evaluates the exact same non-secret eligibility rules as provider claim (restore confirmation, status,
 * expiry, material version, and allowed destinations).
 *
 * @param input Core storage root, live vault backend accessor, and non-Vault fallback resolver.
 * @returns Non-secret authority checker safe to run before streaming chunks.
 */
export function createProviderCredentialAuthorityChecker(
  input: CreateProviderCredentialAuthorityCheckerInput
): ProviderCredentialAuthorityChecker {
  return async (secretRef, context) => {
    if (!secretRef) {
      return { authorized: false, code: 'reference-not-found' };
    }
    if (input.fallback) {
      if (await wholeRestorePending(input.coreDb.dataRoot))
        return { authorized: false, code: 'restore-confirmation-required' };
      const fallbackValue = await input.fallback(secretRef);
      if (fallbackValue != null) {
        return fallbackValue.length > 0
          ? { authorized: true }
          : { authorized: false, code: 'reference-not-found' };
      }
    }
    const referenceId = readVaultReferenceId(secretRef);
    if (!referenceId) {
      return { authorized: false, code: 'reference-not-found' };
    }
    const backend = input.vaultBackend();
    const health = backend.health().state;
    if (health !== 'available') {
      return {
        authorized: false,
        code: health === 'locked' ? 'vault-locked' : 'backend-unavailable',
      };
    }
    const eligibility = await checkServerProviderVaultEligibilityOffMain(input.coreDb.dataRoot, {
      referenceId,
      ...(context?.destination ? { destination: context.destination } : {}),
      ...(input.now ? { now: input.now() } : {}),
    });
    const liveBackend = input.vaultBackend();
    const liveHealth = liveBackend.health().state;
    if (liveHealth !== 'available') {
      return {
        authorized: false,
        code: liveHealth === 'locked' ? 'vault-locked' : 'backend-unavailable',
      };
    }
    return eligibility;
  };
}

/**
 * Creates the live credential-presence predicate without resolving Vault material or recording use.
 * It answers with what a use got when Core last checked the secret, and permits nothing: a use asks the
 * Vault itself. A removal asks something else: whether there may be a secret that has to be withdrawn.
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
    if (!input.vaultBackend) return false;
    try {
      const known = input.vaultBackend().knownSecrets().get(referenceId);
      if (!known || known.account) return false;
      return purpose === 'removal' || known.refusal === null;
    } catch {
      // The Vault is locked or could not be checked. Then nobody can use the secret, and there may be one.
      return purpose === 'removal';
    }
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

/**
 * Revokes one exact server key reference before its Provider profile is removed.
 * Core withdraws the reference first. Its material is erased afterwards.
 *
 * @param input Existing Core and current backend dependencies.
 * @param secretRef Exact authored Vault reference; external references cannot be revoked here.
 * @throws VaultBackendError with redacted failure when authority or either effect fails.
 */
export async function revokeVaultProviderCredential(
  input: Pick<CreateVaultProviderCredentialResolverInput, 'coreDb' | 'vaultBackend'>,
  secretRef: string,
  actor: import('@openkit/protocol').ActorRef
): Promise<void> {
  const referenceId = readVaultReferenceId(secretRef);
  if (!referenceId)
    throw new VaultBackendError(
      'backend-unavailable',
      'Provider secret reference cannot be revoked through Vault.'
    );
  const backend = input.vaultBackend();
  try {
    const { dataRoot } = input.coreDb;
    if ((await checkProviderKeyForRemoval(dataRoot, referenceId)) === 'absent') return;
    await revokeVaultReferenceOffMain(dataRoot, {
      referenceId,
      actor,
      owner: { ownerScope: 'server' },
    });
  } catch (cause) {
    if (isUnknownVaultEnd(cause)) throw new VaultChangeUnknownError({ cause });
    throw new VaultBackendError(
      'backend-unavailable',
      'Vault mutation failed; inspect inventory before a new request.',
      { cause }
    );
  }
  await backend.erase({ referenceId, owner: { ownerScope: 'server' } });
}
