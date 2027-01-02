import { RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { z } from 'zod';

import {
  ProviderSubscriptionAccountSlotIdSchema,
  resolveProviderSubscriptionFamily,
  type SubscriptionProviderId,
} from './provider-subscription.js';

/**
 * Supported provider profile kinds.
 */
export const ProviderKindSchema = z.enum(['direct', 'llm-gateway', 'local', 'oauth', 'custom']);

/**
 * Supported provider profile kind.
 */
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

/** Explicit provider-subscription account binding. */
const ProviderSubscriptionAccountExtensionSchema = z
  .object({
    accountSlotId: ProviderSubscriptionAccountSlotIdSchema,
  })
  .strict();

/** Built-in supervised local backends. Ordinary `kind: local` profiles omit this binding. */
export const LocalBackendIdSchema = z.enum(['sherpa-onnx-asr', 'llama-cpp', 'apple-native']);

/** Managed-process binding. The route's providerModel is the model identity. */
export const LocalBackendBindingSchema = z
  .object({
    backendId: LocalBackendIdSchema,
  })
  .strict();

/** Supervised local backend id. */
export type LocalBackendId = z.infer<typeof LocalBackendIdSchema>;

/**
 * Strict OpenKit-owned provider extension namespace schema.
 */
export const OpenKitProviderExtensionSchema = z
  .object({
    subscriptionAccount: ProviderSubscriptionAccountExtensionSchema.optional(),
    localBackend: LocalBackendBindingSchema.optional(),
  })
  .strict();

/**
 * Provider extension schema with typed OpenKit-owned extensions and open vendor namespaces.
 */
export const ProviderExtensionsSchema = z
  .object({
    openkit: OpenKitProviderExtensionSchema.optional(),
  })
  .catchall(z.unknown());

/**
 * Provider readiness status.
 */
export const ProviderReadinessStatusSchema = z.enum([
  'ready',
  'degraded',
  'blocked',
  'disabled',
  'unknown',
]);

/**
 * Provider readiness payload.
 */
export const ProviderReadinessSchema = z
  .object({
    message: z.string().optional(),
    status: ProviderReadinessStatusSchema,
  })
  .strict();

const ModelModalitySchema = z.enum(['audio', 'image', 'pdf', 'text', 'video']);

/** Strict models.dev control shapes; string values are filtered against Core effort levels at projection. */
export const ProviderReasoningOptionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('toggle') }).strict(),
  z.object({ type: z.literal('effort'), values: z.array(z.string()) }).strict(),
]);

/** One authored reasoning control; catalog-only values do not extend the Core vocabulary. */
export type ProviderReasoningOption = z.infer<typeof ProviderReasoningOptionSchema>;

/** One complete context-window pricing tier in USD per million tokens (D13). */
export const ModelCostTierSchema = z
  .object({
    inputTokensAbove: z.number().int().nonnegative(),
    input: z.number().finite().nonnegative(),
    output: z.number().finite().nonnegative(),
    cacheRead: z.number().finite().nonnegative(),
    cacheWrite: z.number().finite().nonnegative(),
  })
  .strict();

/** One complete context-window pricing tier. */
export type ModelCostTier = z.infer<typeof ModelCostTierSchema>;

/** One models.dev-shaped Provider model metadata entry. */
export const ProviderModelMetadataEntrySchema = z
  .object({
    // Metadata cannot introduce a credential binding.
    secretRef: z.never().optional(),
    attachment: z.boolean().optional(),
    cost: z
      .object({
        cache_read: z.number().finite().nonnegative().optional(),
        cache_write: z.number().finite().nonnegative().optional(),
        input: z.number().finite().nonnegative().optional(),
        output: z.number().finite().nonnegative().optional(),
        tiers: z.array(ModelCostTierSchema).optional(),
      })
      .strip()
      .optional(),
    family: z.string().min(1).optional(),
    limit: z
      .object({
        context: z.number().int().positive().optional(),
        output: z.number().int().positive().optional(),
      })
      .strip()
      .optional(),
    modalities: z
      .object({
        input: z.array(ModelModalitySchema).optional(),
        output: z.array(ModelModalitySchema).optional(),
      })
      .strip()
      .optional(),
    reasoning: z.boolean().optional(),
    reasoning_options: z.array(ProviderReasoningOptionSchema).optional(),
    temperature: z.boolean().optional(),
    tool_call: z.boolean().optional(),
  })
  .strip();

/** Per-native-id Provider model metadata map. */
export const ProviderModelMetadataSchema = z.record(
  z.string().min(1),
  ProviderModelMetadataEntrySchema
);

/** Shared provider-profile fields before cross-field validation. */
const ProviderProfileObjectSchema = z
  .object({
    // Credential and native request carriers stay excluded rather than becoming ignored metadata.
    apiKey: z.never().optional(),
    clientSecret: z.never().optional(),
    secret: z.never().optional(),
    token: z.never().optional(),
    extraBody: z.never().optional(),
    extraHeaders: z.never().optional(),
    baseUrl: z
      .string()
      .url()
      .refine((value) => {
        if (!URL.canParse(value)) {
          return true;
        }

        const url = new URL(value);
        return !url.username && !url.password;
      }, 'Provider base URL must not contain credentials; use secretRef.')
      .optional(),
    category: z.string().min(1).optional(),
    defaultModel: z.string().min(1).optional(),
    displayName: z.string().min(1),
    extensions: ProviderExtensionsSchema.optional(),
    id: z.string().min(1),
    kind: ProviderKindSchema,
    modelMetadata: ProviderModelMetadataSchema.optional(),
    models: z.array(z.string().min(1)).min(1),
    readiness: ProviderReadinessSchema.strip().optional(),
    secretRef: z.string().min(1).optional(),
    vendor: z.string().min(1).optional(),
  })
  .strip();

/**
 * Adds provider-subscription issues shared by profile and server-instance schemas.
 *
 * @param profile Provider fields to validate without server-only extensions.
 * @param context Zod refinement context that receives exact issue paths and messages.
 */
function addProviderProfileCrossFieldIssues(
  profile: z.infer<typeof ProviderProfileObjectSchema>,
  context: z.RefinementCtx
): void {
  const subscriptionAccount = profile.extensions?.openkit?.subscriptionAccount;
  let subscriptionFamily: SubscriptionProviderId | null;

  try {
    subscriptionFamily = resolveProviderSubscriptionFamily(profile);
  } catch {
    context.addIssue({
      code: 'custom',
      message: 'Provider vendor and id select conflicting subscription families.',
      path: ['vendor'],
    });
    return;
  }

  if (profile.kind === 'oauth' && subscriptionFamily) {
    if (!subscriptionAccount) {
      context.addIssue({
        code: 'custom',
        message: 'Supported subscription OAuth profiles require an explicit account slot.',
        path: ['extensions', 'openkit', 'subscriptionAccount'],
      });
    }
    if (profile.secretRef !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Subscription OAuth profiles must not declare secretRef.',
        path: ['secretRef'],
      });
    }
    if (profile.baseUrl !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'Subscription OAuth profiles must not declare baseUrl.',
        path: ['baseUrl'],
      });
    }
  } else if (subscriptionAccount) {
    context.addIssue({
      code: 'custom',
      message: 'Subscription accounts require a supported OAuth provider family.',
      path: ['extensions', 'openkit', 'subscriptionAccount'],
    });
  }

  for (const modelId of Object.keys(profile.modelMetadata ?? {})) {
    if (!profile.models.includes(modelId)) {
      context.addIssue({
        code: 'custom',
        message: `modelMetadata key is not in the provider model list: ${modelId}.`,
        path: ['modelMetadata', modelId],
      });
    }
  }

  const localBackend = profile.extensions?.openkit?.localBackend;
  if (localBackend) {
    if (profile.kind !== 'local') {
      context.addIssue({
        code: 'custom',
        message: 'localBackend requires a local provider.',
        path: ['extensions', 'openkit', 'localBackend'],
      });
    }
    if (profile.secretRef !== undefined) {
      context.addIssue({
        code: 'custom',
        message: 'localBackend profiles must not declare secretRef.',
        path: ['secretRef'],
      });
    }
  }
}

/**
 * Logical provider profile schema, independent of retained-file framing.
 */
export const ProviderProfileSchema = ProviderProfileObjectSchema.superRefine(
  addProviderProfileCrossFieldIssues
);

/** Authored Provider v1; only its historical gateway kind is normalized, without rewriting bytes. */
export const AuthoredProviderProfileSchema = ProviderProfileObjectSchema.extend({
  kind: z.preprocess((kind) => (kind === 'gateway' ? 'llm-gateway' : kind), ProviderKindSchema),
  schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
}).superRefine(addProviderProfileCrossFieldIssues);

/**
 * Configured provider instance schema derived from the canonical provider profile.
 *
 * Materialized runtime instances require an explicit vendor and cannot declare profile-derived category or readiness state.
 */
export const OpenKitProviderInstanceSchema = z
  .object(ProviderProfileObjectSchema.shape)
  .omit({
    category: true,
    readiness: true,
  })
  .extend({
    vendor: ProviderProfileObjectSchema.shape.vendor.unwrap(),
    modelMetadata: z
      .record(
        z.string().min(1),
        ProviderModelMetadataEntrySchema.strict().extend({
          cost: ProviderModelMetadataEntrySchema.shape.cost.unwrap().strict().optional(),
          limit: ProviderModelMetadataEntrySchema.shape.limit.unwrap().strict().optional(),
          modalities: ProviderModelMetadataEntrySchema.shape.modalities
            .unwrap()
            .strict()
            .optional(),
        })
      )
      .optional(),
  })
  .strict()
  .superRefine(addProviderProfileCrossFieldIssues);

/**
 * Logical provider profile, without a retained-file marker.
 */
export type ProviderProfile = z.infer<typeof ProviderProfileSchema>;

/** Authored Provider file with its required retained-format marker. */
export type AuthoredProviderProfile = z.infer<typeof AuthoredProviderProfileSchema>;
