import { createRequire } from 'node:module';
import { GATEWAY_SHIPPED_TIER_IDS } from '@openkit/config-schema';
import { expect, it } from 'vitest';

import { SHIPPED_MODEL_TIERS } from './shipped-model-tiers.js';
import { officialProviderBaseUrl } from './stock-providers.js';

interface CatalogModel {
  readonly tool_call?: boolean;
  readonly limit?: { readonly context?: number; readonly output?: number };
  readonly modalities?: { readonly input?: readonly string[] };
}

// The present catalog alone: the Gateway also knows models that their vendor has taken away.
const catalog = createRequire(import.meta.url)(
  '@openkit/models-dev-catalog/snapshots/2026-12-25/api.json'
) as Record<string, { readonly models: Record<string, CatalogModel> }>;

const shipped = Object.entries(SHIPPED_MODEL_TIERS).flatMap(([tier, models]) =>
  models.map((entry) => ({ tier, ...entry }))
);

it('every shipped tier is non-empty and lists openai-codex before openai for shared models', () => {
  for (const tier of GATEWAY_SHIPPED_TIER_IDS) {
    const entries = SHIPPED_MODEL_TIERS[tier];
    expect(entries.length, `shipped tier ${tier} must not be empty`).toBeGreaterThan(0);
    const firstCodexByModel = new Map<string, number>();
    const firstOpenAiByModel = new Map<string, number>();
    entries.forEach((entry, index) => {
      if (entry.provider === 'openai-codex' && !firstCodexByModel.has(entry.model)) {
        firstCodexByModel.set(entry.model, index);
      }
      if (entry.provider === 'openai' && !firstOpenAiByModel.has(entry.model)) {
        firstOpenAiByModel.set(entry.model, index);
      }
    });
    for (const [modelName, codexIndex] of firstCodexByModel) {
      const openAiIndex = firstOpenAiByModel.get(modelName);
      if (openAiIndex !== undefined) {
        expect(
          codexIndex,
          `${tier}:${modelName} must list openai-codex before openai`
        ).toBeLessThan(openAiIndex);
      }
    }
  }
});

it.each(shipped)(
  'the catalog knows $model of $provider in $tier as a model that an Agent can use',
  ({ provider, model }) => {
    if (provider !== 'openai-codex') {
      expect(officialProviderBaseUrl(provider)).not.toBeNull();
    }
    // The catalog lists the models of a ChatGPT subscription under their vendor.
    const known = catalog[provider === 'openai-codex' ? 'openai' : provider]?.models[model];
    expect(known?.tool_call).toBe(true);
    expect(known?.limit?.context).toBeGreaterThan(0);
    expect(known?.limit?.output).toBeGreaterThan(0);
    expect(known?.modalities?.input?.length).toBeGreaterThan(0);
    expect(known?.modalities?.input).toContain('text');
    // `status` names a model that is not ready yet, or that its vendor takes away.
    expect(known).not.toHaveProperty('status');
  }
);
