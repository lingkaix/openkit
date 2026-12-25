import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

import { SHIPPED_MODEL_TIERS } from './shipped-model-tiers.js';

interface CatalogModel {
  readonly tool_call?: boolean;
  readonly limit?: { readonly context?: number; readonly output?: number };
}

// The present catalog alone: the Gateway also knows models that their vendor has taken away.
const catalog = createRequire(import.meta.url)(
  '@openkit/models-dev-catalog/snapshots/2026-12-25/api.json'
) as Record<string, { readonly models: Record<string, CatalogModel> }>;

const shipped = Object.entries(SHIPPED_MODEL_TIERS).flatMap(([tier, models]) =>
  models.map((entry) => ({ tier, ...entry }))
);

it.each(shipped)(
  'the catalog knows $model of $provider in $tier as a model that an Agent can use',
  ({ provider, model }) => {
    // The catalog lists the models of a ChatGPT subscription under their vendor.
    const known = catalog[provider === 'openai-codex' ? 'openai' : provider]?.models[model];
    expect(known?.tool_call).toBe(true);
    expect(known?.limit?.context).toBeGreaterThan(0);
    expect(known?.limit?.output).toBeGreaterThan(0);
    // `status` names a model that is not ready yet, or that its vendor takes away.
    expect(known).not.toHaveProperty('status');
  }
);
