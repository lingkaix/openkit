import {
  resolveProviderSubscriptionFamily,
  type SubscriptionProviderId,
} from '@openkit/config-schema';
import type { ProviderProfile } from '../config/providers-loader.js';
import { officialProviderBaseUrl } from '../llm/stock-providers.js';
import { probeLocalSupply } from '../local-ai/supply.js';
import { originOfEndpoint } from '../vault/destination.js';
import {
  gatewayCapabilitiesForProfile,
  isProviderProfileDispatchable,
  type ProviderGatewayCapabilities,
  providerRequiresCredentials,
  readProviderAdapterId,
} from './profile-capabilities.js';
import {
  type ProviderCredentialResolver,
  type ProviderCredentialUseContext,
  type ProviderRegistry,
  resolveProviderSecretRef,
} from './registry.js';

/** Secret-bearing provider configuration used by internal LLM callers. */
export interface ResolvedLLMProviderConfig {
  /** Pi AI adapter identity, distinct from the configured instance id. */
  readonly adapterId: string;
  /** Resolved credential, never returned through app APIs. */
  readonly apiKey: string | null;
  /** Effective provider endpoint. */
  readonly baseUrl: string | null;
  /** Human-readable provider name. */
  readonly displayName: string;
  /** Gateway endpoint support matrix. */
  readonly gatewayCapabilities: ProviderGatewayCapabilities;
  /** Configured provider instance id. */
  readonly id: string;
  /** Models explicitly authorized by the provider profile. */
  readonly models: readonly string[];
  /** Optional projected extension and profile metadata keyed by native model id. */
  readonly modelMetadata?: ProviderProfile['modelMetadata'];
  /** Configured vendor identity used for catalog lookup. */
  readonly vendor?: string;
  /** Whether dispatch requires an explicit credential. */
  readonly requiresApiKey: boolean;
  /** Provider-neutral subscription family for strict OAuth account profiles. */
  readonly subscriptionProviderId?: SubscriptionProviderId;
  /** Exact provider-scoped account slot for strict OAuth account profiles. */
  readonly accountSlotId?: string;
}

/** Resolves live credentials for one Provider from an already admitted registry. */
export type RegistryGatewayProviderResolver = (
  providerId: string,
  model: string,
  context: ProviderCredentialUseContext | undefined,
  registry: ProviderRegistry
) => ResolvedLLMProviderConfig | Promise<ResolvedLLMProviderConfig>;

function safeOriginOfEndpoint(endpoint: string | null): string | undefined {
  if (!endpoint) return undefined;
  try {
    return originOfEndpoint(endpoint);
  } catch {
    return undefined;
  }
}

function resolveStockProviderOrigin(profile: ProviderProfile): string | undefined {
  const candidates = [readProviderAdapterId(profile), profile.vendor, profile.id].filter(
    (value): value is string => typeof value === 'string' && value.length > 0
  );
  for (const candidate of candidates) {
    const origin = safeOriginOfEndpoint(officialProviderBaseUrl(candidate));
    if (origin) return origin;
  }
  return undefined;
}

/** Resolves non-secret provider metadata and capabilities without claiming any Vault value. */
export function resolveProviderProfileMetadataToLLMConfig(
  profile: ProviderProfile,
  modelId?: string
): ResolvedLLMProviderConfig {
  if (!isProviderProfileDispatchable(profile)) {
    throw new Error(`LLM provider is not dispatchable: ${profile.id}`);
  }
  const subscriptionProviderId = resolveProviderSubscriptionFamily(profile);
  const accountSlotId = profile.extensions?.openkit?.subscriptionAccount?.accountSlotId;
  const isSubscriptionProfile =
    profile.kind === 'oauth' &&
    subscriptionProviderId !== null &&
    accountSlotId !== undefined &&
    profile.secretRef === undefined &&
    profile.baseUrl === undefined;
  const localBackend = profile.extensions?.openkit?.localBackend;
  const liveBaseUrl =
    localBackend && modelId ? probeLocalSupply(localBackend.backendId, modelId).baseUrl : null;
  return {
    adapterId: isSubscriptionProfile ? subscriptionProviderId : readProviderAdapterId(profile),
    apiKey: null,
    baseUrl: liveBaseUrl ?? profile.baseUrl ?? null,
    displayName: profile.displayName,
    gatewayCapabilities: gatewayCapabilitiesForProfile(profile),
    id: profile.id,
    models: [...profile.models],
    ...(profile.modelMetadata ? { modelMetadata: profile.modelMetadata } : {}),
    ...(profile.vendor ? { vendor: profile.vendor } : {}),
    requiresApiKey: localBackend
      ? false
      : isSubscriptionProfile
        ? false
        : providerRequiresCredentials(profile),
    ...(isSubscriptionProfile ? { accountSlotId, subscriptionProviderId } : {}),
  };
}

/**
 * Converts a runtime provider profile into the secret-bearing config used by LLM clients.
 *
 * @param profile Provider profile loaded from runtime config.
 * @param credentialResolver Optional secret-ref resolver.
 * @returns Resolved provider config for Gateway dispatch.
 */
export async function resolveProviderProfileToLLMConfig(
  profile: ProviderProfile,
  credentialResolver?: ProviderCredentialResolver,
  modelId?: string
): Promise<ResolvedLLMProviderConfig> {
  const metadata = resolveProviderProfileMetadataToLLMConfig(profile, modelId);
  const destination = safeOriginOfEndpoint(metadata.baseUrl) ?? resolveStockProviderOrigin(profile);
  const apiKey = await resolveProviderSecretRef(
    profile,
    credentialResolver
      ? (secretRef, context) =>
          credentialResolver(secretRef, {
            ...context,
            ...(destination ? { destination } : {}),
          })
      : undefined
  );
  return {
    ...metadata,
    apiKey,
  };
}
