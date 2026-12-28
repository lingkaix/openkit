import { describe, expect, it } from 'vitest';
import { getConfigSchemaCatalog } from './catalog.js';
import {
  canonicalPresetModel,
  GATEWAY_PRESET_TIER_IDS,
  ModelPresetsConfigSchema,
} from './model-presets.js';
import { getConfigPolicyCatalog } from './policy.js';

function basePreset() {
  return {
    schemaVersion: 1 as const,
    requiredFeatures: [] as string[],
    tiers: {
      pro: [
        { provider: 'openai-codex', model: 'm-pro' },
        { provider: 'openai', model: 'm-pro' },
      ],
      core: [{ provider: 'anthropic', model: 'm-core' }],
      flash: [],
      lite: [{ provider: 'openrouter', model: 'openai/m-lite' }],
    },
    extensions: { note: { keep: true } },
  };
}

describe('ModelPresetsConfigSchema', () => {
  it('accepts valid four-tier presets, preserves extensions, strips unknown root keys, and registers catalog/policy', () => {
    const parsed = ModelPresetsConfigSchema.parse({
      ...basePreset(),
      unknownDescriptiveKey: 'ignored',
    });
    expect(parsed.tiers.pro).toHaveLength(2);
    expect(parsed.tiers.flash).toEqual([]);
    expect(parsed.extensions).toEqual({ note: { keep: true } });
    expect('unknownDescriptiveKey' in parsed).toBe(false);
    expect(getConfigSchemaCatalog().find((entry) => entry.kind === 'model-preset')).toBeDefined();
    expect(
      getConfigPolicyCatalog().find((entry) => entry.kind === 'model-preset')?.reloadClass
    ).toBe('hot-swappable');
  });

  it('fails closed on missing or unknown schemaVersion and unsupported requiredFeatures', () => {
    expect(
      ModelPresetsConfigSchema.safeParse({ ...basePreset(), schemaVersion: undefined }).success
    ).toBe(false);
    expect(ModelPresetsConfigSchema.safeParse({ ...basePreset(), schemaVersion: 2 }).success).toBe(
      false
    );
    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        requiredFeatures: ['future.preset.v2'],
      }).success
    ).toBe(false);
  });

  it('fails closed on missing tiers, unknown tier names, and unknown entry fields', () => {
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const tiers = { ...basePreset().tiers };
      delete tiers[tier];
      expect(ModelPresetsConfigSchema.safeParse({ ...basePreset(), tiers }).success).toBe(false);
    }

    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        tiers: { ...basePreset().tiers, proo: [] },
      }).success
    ).toBe(false);

    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        tiers: {
          ...basePreset().tiers,
          core: [{ provider: 'openai', model: 'm-core', baseUrl: 'https://evil.example' }],
        },
      }).success
    ).toBe(false);
  });

  it('rejects leading/trailing whitespace and duplicate exact or prefixed entries in a tier', () => {
    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        tiers: { ...basePreset().tiers, core: [{ provider: ' openai', model: 'm-core' }] },
      }).success
    ).toBe(false);

    const dupExact = ModelPresetsConfigSchema.safeParse({
      ...basePreset(),
      tiers: {
        ...basePreset().tiers,
        core: [
          { provider: 'openai', model: 'm-core' },
          { provider: 'openai', model: 'm-core' },
        ],
      },
    });
    expect(dupExact.success).toBe(false);
    if (!dupExact.success) expect(dupExact.error.issues[0]?.path).toEqual(['tiers', 'core', 1]);

    const dupPrefixed = ModelPresetsConfigSchema.safeParse({
      ...basePreset(),
      tiers: {
        ...basePreset().tiers,
        core: [
          { provider: 'openai-codex', model: 'm-core' },
          { provider: 'openai-codex', model: 'openai-codex/m-core' },
        ],
      },
    });
    expect(dupPrefixed.success).toBe(false);
    if (!dupPrefixed.success)
      expect(dupPrefixed.error.issues[0]?.path).toEqual(['tiers', 'core', 1]);
  });

  it('rejects inverted subscription/paid pairs for the same canonical model (including prefixed spellings) while keeping distinct models reorderable and either entry removable', () => {
    expect(canonicalPresetModel('openai-codex', 'openai-codex/m-1')).toBe('m-1');
    expect(canonicalPresetModel('openrouter', 'openai/m-1')).toBe('openai/m-1');

    const inverted = ModelPresetsConfigSchema.safeParse({
      ...basePreset(),
      tiers: {
        ...basePreset().tiers,
        core: [
          { provider: 'openai', model: 'm-shared' },
          { provider: 'openai-codex', model: 'm-shared' },
        ],
      },
    });
    expect(inverted.success).toBe(false);
    if (!inverted.success) expect(inverted.error.issues[0]?.path).toEqual(['tiers', 'core', 1]);

    const invertedPrefixed = ModelPresetsConfigSchema.safeParse({
      ...basePreset(),
      tiers: {
        ...basePreset().tiers,
        core: [
          { provider: 'openai', model: 'openai/m-shared' },
          { provider: 'openai-codex', model: 'openai-codex/m-shared' },
        ],
      },
    });
    expect(invertedPrefixed.success).toBe(false);
    if (!invertedPrefixed.success)
      expect(invertedPrefixed.error.issues[0]?.path).toEqual(['tiers', 'core', 1]);

    // Distinct models are freely reorderable.
    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        tiers: {
          ...basePreset().tiers,
          core: [
            { provider: 'openai', model: 'm-alpha' },
            { provider: 'openai-codex', model: 'm-beta' },
          ],
        },
      }).success
    ).toBe(true);

    // Removing either entry is valid.
    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        tiers: { ...basePreset().tiers, core: [{ provider: 'openai', model: 'm-shared' }] },
      }).success
    ).toBe(true);
    expect(
      ModelPresetsConfigSchema.safeParse({
        ...basePreset(),
        tiers: { ...basePreset().tiers, core: [{ provider: 'openai-codex', model: 'm-shared' }] },
      }).success
    ).toBe(true);
  });
});
