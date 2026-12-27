import { z } from 'zod';
import { AuthoredConfigRequiredFeaturesSchema } from './schema-evolution.js';

/** Closed set of Logical Model IDs that may declare `routes: "preset"`. */
export const GATEWAY_PRESET_TIER_IDS = ['pro', 'core', 'flash', 'lite'] as const;

/** One preset tier Logical Model ID. */
export type GatewayPresetTierId = (typeof GATEWAY_PRESET_TIER_IDS)[number];

/** Returns true when a Logical Model ID belongs to the closed preset tier set. */
export function isGatewayPresetTierId(id: string): id is GatewayPresetTierId {
  return (GATEWAY_PRESET_TIER_IDS as readonly string[]).includes(id);
}

/**
 * Closed subscription-to-paid-vendor pairing used to enforce subscription-before-paid-key priority
 * for the same canonical model without embedding any model names in code.
 */
export const SUBSCRIPTION_PAID_VENDOR_PAIRS: Readonly<Record<string, string>> = {
  'openai-codex': 'openai',
};

/**
 * Normalizes a preset model name by stripping one optional leading `<provider>/` prefix.
 * Aggregator maker prefixes (such as OpenRouter `openai/...`) stay intact.
 */
export function canonicalPresetModel(provider: string, model: string): string {
  const prefix = `${provider}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}

const NonBlankUntrimmedStringSchema = z
  .string()
  .min(1)
  .refine((value) => value === value.trim(), 'Value must not have leading or trailing whitespace.');

/** One ordered provider/model candidate inside a preset tier. */
export const ModelPresetEntrySchema = z.strictObject({
  provider: NonBlankUntrimmedStringSchema,
  model: NonBlankUntrimmedStringSchema,
});

/** One ordered provider/model preset candidate. */
export type ModelPresetEntry = z.infer<typeof ModelPresetEntrySchema>;

/** Closed set of the four preset tier arrays. */
export const ModelPresetTiersSchema = z.strictObject({
  pro: z.array(ModelPresetEntrySchema),
  core: z.array(ModelPresetEntrySchema),
  flash: z.array(ModelPresetEntrySchema),
  lite: z.array(ModelPresetEntrySchema),
});

/**
 * Server-scoped default model preset file (`DATA_ROOT/config/model-presets.jsonc`).
 *
 * Root allows unknown descriptive keys (stripped and warned under A-EVO-87/A-EVO-88) and an open
 * `extensions` map that never affects selection. `tiers` and every entry stay strict so missing
 * tiers, unknown tier names, unauthorized fields, duplicates, and inverted subscription/paid pairs
 * fail closed.
 */
export const ModelPresetsConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    tiers: ModelPresetTiersSchema,
    extensions: z.record(z.string().min(1), z.unknown()).optional(),
  })
  .strip()
  .superRefine((value, ctx) => {
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const entries = value.tiers[tier];
      const seenExact = new Set<string>();
      const paidIndexByVendorModel = new Map<string, number>();

      for (const [index, entry] of entries.entries()) {
        const canonicalModel = canonicalPresetModel(entry.provider, entry.model);
        const dedupeKey = `${entry.provider}\0${canonicalModel}`;
        if (seenExact.has(dedupeKey)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate preset entry for ${entry.provider}/${canonicalModel} in tier "${tier}".`,
            path: ['tiers', tier, index],
          });
          continue;
        }
        seenExact.add(dedupeKey);

        const pairedPaidVendor = Object.hasOwn(SUBSCRIPTION_PAID_VENDOR_PAIRS, entry.provider)
          ? SUBSCRIPTION_PAID_VENDOR_PAIRS[entry.provider]
          : undefined;
        if (pairedPaidVendor) {
          const paidKey = `${pairedPaidVendor}\0${canonicalModel}`;
          const earlierPaidIndex = paidIndexByVendorModel.get(paidKey);
          if (earlierPaidIndex !== undefined) {
            ctx.addIssue({
              code: 'custom',
              message: `Subscription entry ${entry.provider}/${entry.model} must appear before paid ${pairedPaidVendor} entry for the same model in tier "${tier}" (or remove one of them).`,
              path: ['tiers', tier, index],
            });
          }
        } else {
          const paidKey = `${entry.provider}\0${canonicalModel}`;
          if (!paidIndexByVendorModel.has(paidKey)) {
            paidIndexByVendorModel.set(paidKey, index);
          }
        }
      }
    }
  });

/** Validated server-scoped model preset configuration. */
export type ModelPresetsConfig = z.infer<typeof ModelPresetsConfigSchema>;
