import { describe, expect, it } from 'vitest';
import { getConfigSchemaCatalog } from './catalog.js';
import { ModelPresetsConfigV1Schema } from './config-kinds.js';
import { canonicalPresetModel, GATEWAY_PRESET_TIER_IDS } from './model-presets.js';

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
    extensions: { schemaVersion: 1 as const, note: { keep: true } },
  };
}

describe('ModelPresetsConfigV1Schema', () => {
  it('accepts four tiers, preserves versioned extensions, refuses unknown root keys and registers the schema', () => {
    const parsed = ModelPresetsConfigV1Schema.parse(basePreset());
    expect(parsed.tiers.pro).toHaveLength(2);
    expect(parsed.tiers.flash).toEqual([]);
    expect(parsed.extensions).toEqual({ schemaVersion: 1, note: { keep: true } });

    const unknownRoot = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      unknownDescriptiveKey: 'refused',
    });
    expect(unknownRoot.success).toBe(false);
    if (!unknownRoot.success) expect(unknownRoot.error.issues[0]?.path).toEqual([]);

    expect(getConfigSchemaCatalog().find((entry) => entry.kind === 'model-preset')).toBeDefined();
  });

  it('fails closed on missing or unknown schemaVersion and unsupported requiredFeatures', () => {
    const missingVersion = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      schemaVersion: undefined,
    });
    expect(missingVersion.success).toBe(false);
    if (!missingVersion.success)
      expect(missingVersion.error.issues[0]?.path).toEqual(['schemaVersion']);

    const wrongVersion = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      schemaVersion: 2,
    });
    expect(wrongVersion.success).toBe(false);
    if (!wrongVersion.success)
      expect(wrongVersion.error.issues[0]?.path).toEqual(['schemaVersion']);

    const futureFeature = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      requiredFeatures: ['future.preset.v2'],
    });
    expect(futureFeature.success).toBe(false);
    if (!futureFeature.success) {
      expect(futureFeature.error.issues[0]?.path).toEqual(['requiredFeatures', 0]);
    }
  });

  it('fails closed on missing tiers, unknown tier names, and unknown entry fields', () => {
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const tiers = { ...basePreset().tiers };
      delete tiers[tier];
      const missingTier = ModelPresetsConfigV1Schema.safeParse({ ...basePreset(), tiers });
      expect(missingTier.success).toBe(false);
      if (!missingTier.success) expect(missingTier.error.issues[0]?.path).toEqual(['tiers', tier]);
    }

    const unknownTier = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      tiers: { ...basePreset().tiers, proo: [] },
    });
    expect(unknownTier.success).toBe(false);
    if (!unknownTier.success) expect(unknownTier.error.issues[0]?.path).toEqual(['tiers']);

    const extraEntryField = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      tiers: {
        ...basePreset().tiers,
        core: [{ provider: 'openai', model: 'm-core', baseUrl: 'https://evil.example' }],
      },
    });
    expect(extraEntryField.success).toBe(false);
    if (!extraEntryField.success) {
      expect(extraEntryField.error.issues[0]?.path).toEqual(['tiers', 'core', 0]);
    }
  });

  it('rejects leading/trailing whitespace and duplicate exact or prefixed entries in a tier', () => {
    const leadingWhitespace = ModelPresetsConfigV1Schema.safeParse({
      ...basePreset(),
      tiers: { ...basePreset().tiers, core: [{ provider: ' openai', model: 'm-core' }] },
    });
    expect(leadingWhitespace.success).toBe(false);
    if (!leadingWhitespace.success) {
      expect(leadingWhitespace.error.issues[0]?.path).toEqual(['tiers', 'core', 0, 'provider']);
    }

    const dupExact = ModelPresetsConfigV1Schema.safeParse({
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

    const dupPrefixed = ModelPresetsConfigV1Schema.safeParse({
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

    const inverted = ModelPresetsConfigV1Schema.safeParse({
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

    const invertedPrefixed = ModelPresetsConfigV1Schema.safeParse({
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
      ModelPresetsConfigV1Schema.safeParse({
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
      ModelPresetsConfigV1Schema.safeParse({
        ...basePreset(),
        tiers: { ...basePreset().tiers, core: [{ provider: 'openai', model: 'm-shared' }] },
      }).success
    ).toBe(true);
    expect(
      ModelPresetsConfigV1Schema.safeParse({
        ...basePreset(),
        tiers: { ...basePreset().tiers, core: [{ provider: 'openai-codex', model: 'm-shared' }] },
      }).success
    ).toBe(true);
  });
});
