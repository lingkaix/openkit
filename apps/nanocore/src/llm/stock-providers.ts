import { createModels, type MutableModels, type Provider } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { googleProvider } from '@earendil-works/pi-ai/providers/google';
import { groqProvider } from '@earendil-works/pi-ai/providers/groq';
import { moonshotaiProvider } from '@earendil-works/pi-ai/providers/moonshotai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openrouterProvider } from '@earendil-works/pi-ai/providers/openrouter';
import { xaiProvider } from '@earendil-works/pi-ai/providers/xai';
import { zaiProvider } from '@earendil-works/pi-ai/providers/zai';

/** Adapter ID aliases shared by stock pi-ai lookup and official-endpoint checks. */
export const PI_AI_PROVIDER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  moonshot: ['moonshotai'],
  zhipu: ['zai'],
};

/** Returns only owned alias entries for an adapter ID, never Object.prototype properties. */
export function piAiProviderAliases(adapterId: string): readonly string[] {
  return Object.hasOwn(PI_AI_PROVIDER_ALIASES, adapterId) ? PI_AI_PROVIDER_ALIASES[adapterId]! : [];
}

/**
 * Creates the default pi-ai model collection used by NanoCore provider routing.
 *
 * @returns pi-ai model collection with supported provider families registered.
 */
export function createDefaultPiAiGatewayModels(): MutableModels {
  const models = createModels();
  models.setProvider(anthropicProvider());
  models.setProvider(deepseekProvider());
  models.setProvider(googleProvider());
  models.setProvider(groqProvider());
  models.setProvider(moonshotaiProvider());
  models.setProvider(openaiProvider());
  models.setProvider(openrouterProvider());
  models.setProvider(xaiProvider());
  models.setProvider(zaiProvider());
  return models;
}

let cachedStockProviders: ReadonlyMap<string, Provider> | undefined;

function getStockProviders(): ReadonlyMap<string, Provider> {
  cachedStockProviders ??= new Map(
    createDefaultPiAiGatewayModels()
      .getProviders()
      .map((provider) => [provider.id, provider])
  );
  return cachedStockProviders;
}

/**
 * Returns the single official endpoint URL owned by the stock pi-ai provider transport.
 *
 * @param adapterId Normalized adapter identity (from `readProviderAdapterId`).
 * @returns Official provider base URL, or null when no stock provider exists for the adapter.
 */
export function officialProviderBaseUrl(adapterId: string): string | null {
  const stock = getStockProviders();
  const candidates = [adapterId, ...piAiProviderAliases(adapterId)];
  for (const id of candidates) {
    const baseUrl = stock.get(id)?.baseUrl;
    if (typeof baseUrl === 'string' && baseUrl.trim().length > 0) {
      return baseUrl;
    }
  }
  return null;
}

function normalizeOfficialEndpoint(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const normalizedPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return null;
  }
}

/**
 * Returns true only when an adapter has a stock official endpoint and the configured `baseUrl`
 * is either omitted (using that stock default) or matches that exact official endpoint.
 */
export function matchesOfficialProviderBaseUrl(
  adapterId: string,
  configuredBaseUrl: string | undefined
): boolean {
  const official = officialProviderBaseUrl(adapterId);
  if (official === null) return false;
  if (configuredBaseUrl === undefined) return true;
  const normalizedOfficial = normalizeOfficialEndpoint(official);
  const normalizedConfigured = normalizeOfficialEndpoint(configuredBaseUrl);
  return normalizedOfficial !== null && normalizedConfigured === normalizedOfficial;
}
