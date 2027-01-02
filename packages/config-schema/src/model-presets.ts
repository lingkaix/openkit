import { z } from 'zod';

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
