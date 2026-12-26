/** One model that OpenKit offers without configuration. */
export interface ShippedModel {
  /** The subscription family for a subscription, and the vendor for every other Provider profile. */
  readonly provider: string;
  /** The name at that provider, without a prefix. At OpenRouter the maker is part of the name. */
  readonly model: string;
}

/**
 * The models that OpenKit ships for each tier, best choice first. This is data only: the Gateway decides
 * which of them the team can reach. A Provider with an own address is not a shipped provider.
 */
export const SHIPPED_MODEL_TIERS: Readonly<
  Record<'pro' | 'core' | 'flash' | 'lite', readonly ShippedModel[]>
> = {
  // A subscription stands before the paid API key of the same model.
  pro: [
    { provider: 'openai-codex', model: 'gpt-6.3-astra' },
    { provider: 'openai', model: 'gpt-6.3-astra' },
    { provider: 'anthropic', model: 'claude-opus-5-6' },
    { provider: 'google', model: 'gemini-4-carbon' },
    { provider: 'xai', model: 'grok-4.7' },
    { provider: 'openrouter', model: 'openai/gpt-6.3-astra' },
    { provider: 'openrouter', model: 'anthropic/claude-opus-5.6' },
    { provider: 'openrouter', model: 'google/gemini-4-carbon' },
  ],
  core: [
    { provider: 'openai-codex', model: 'gpt-6.2-sol' },
    { provider: 'openai', model: 'gpt-6.2-sol' },
    { provider: 'xai', model: 'grok-4.7' },
    { provider: 'anthropic', model: 'claude-sonnet-5-6' },
    { provider: 'google', model: 'gemini-4-neon' },
    { provider: 'openrouter', model: 'openai/gpt-6.2-sol' },
    { provider: 'openrouter', model: 'x-ai/grok-4.7' },
    { provider: 'openrouter', model: 'anthropic/claude-sonnet-5.6' },
    { provider: 'openrouter', model: 'google/gemini-4-neon' },
  ],
  flash: [
    { provider: 'openai-codex', model: 'gpt-6.1-terra' },
    { provider: 'openai', model: 'gpt-6.1-terra' },
    { provider: 'anthropic', model: 'claude-haiku-5-5' },
    { provider: 'google', model: 'gemini-4-hydrogen' },
    { provider: 'xai', model: 'grok-4.7' },
    { provider: 'openrouter', model: 'openai/gpt-6.1-terra' },
    { provider: 'openrouter', model: 'anthropic/claude-haiku-5.5' },
    { provider: 'openrouter', model: 'google/gemini-4-hydrogen' },
  ],
  lite: [
    { provider: 'openai-codex', model: 'gpt-6-luna' },
    { provider: 'openai', model: 'gpt-6-luna' },
    { provider: 'anthropic', model: 'claude-haiku-5-5' },
    { provider: 'google', model: 'gemini-3.1-flash-lite' },
    { provider: 'xai', model: 'grok-4.7' },
    { provider: 'openrouter', model: 'openai/gpt-6-luna' },
    { provider: 'openrouter', model: 'anthropic/claude-haiku-5.5' },
    { provider: 'openrouter', model: 'google/gemini-3.1-flash-lite' },
  ],
};
