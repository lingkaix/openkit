import { MetaResponseSchema, ReasoningEffortSchema, TimestampSchema } from '@openkit/protocol';
import { z } from 'zod';
import { AppUpdatePreflightResponseSchema } from './app-update.js';
import { addRawSecretIssues } from './raw-secrets.js';
import { RuntimeConfigStatusSchema } from './runtime-config.js';

const GatewayCapabilitiesSchema = z
  .object({
    chatCompletions: z.enum(['native', 'bridged', 'unsupported']),
    responses: z.enum(['native', 'bridged', 'unsupported']),
    // This describes Provider infrastructure, not an offered or activated decision model.
    decisions: z.enum(['native', 'bridged', 'unsupported']).optional(),
  })
  .strict();

const ProviderDiagnosticStatusSchema = z.enum([
  'ready',
  'degraded',
  'blocked',
  'disabled',
  'unknown',
]);

/** Provider diagnostic row returned by App Diagnostics. */
export const ProviderDiagnosticSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    profileId: z.string().min(1).optional(),
    source: z.string().min(1),
    status: ProviderDiagnosticStatusSchema,
  })
  .strict();

const ModalitySchema = z
  .string()
  .refine(
    (value) => ['text', 'image', 'audio', 'video', 'pdf'].includes(value),
    'Unknown core modality.'
  );

const MetadataSourceSchema = z.enum([
  'upstream-snapshot',
  'deployment-extension',
  'profile-override',
]);

/** A public metadata leaf with explicit unknown and its winning composition source. */
function sourcedLeaf<T extends z.ZodType>(value: T) {
  return z
    .object({ value: value.nullable(), source: MetadataSourceSchema.nullable() })
    .strict()
    .refine(
      (leaf) => ('value' in leaf && leaf.value === null) === (leaf.source === null),
      'Unknown values have no source; known values require their source.'
    );
}

/** Effective, non-secret native model metadata from the active Provider registry. */
export const ProviderModelDiagnosticSchema = z
  .object({
    id: z.string().min(1),
    context: sourcedLeaf(z.number().int().positive()),
    output: sourcedLeaf(z.number().int().positive()),
    inputModalities: sourcedLeaf(z.array(ModalitySchema)),
    outputModalities: sourcedLeaf(z.array(ModalitySchema)),
    reasoning: sourcedLeaf(z.boolean()),
    reasoningEffortLevels: sourcedLeaf(z.array(ReasoningEffortSchema)),
    cost: z
      .object({
        input: sourcedLeaf(z.number().nonnegative()),
        output: sourcedLeaf(z.number().nonnegative()),
        cache_read: sourcedLeaf(z.number().nonnegative()),
        cache_write: sourcedLeaf(z.number().nonnegative()),
      })
      .strict(),
  })
  .strict();

/** Closed route supply reasons. Logical chat routes do not emit the transcription-only codes. */
export const RouteUnavailableReasonSchema = z.enum([
  'provider_profile_absent',
  'provider_model_delisted',
  'provider_not_dispatchable',
  'provider_api_key_missing',
  'subscription_vault_unavailable',
  'subscription_account_absent',
  'subscription_account_logged_out',
  'subscription_account_integrity_unavailable',
  'gateway_disabled',
  'provider_base_url_missing',
  'local_backend_disabled',
  'local_model_not_downloaded',
  'local_backend_starting',
  'local_backend_unhealthy',
]);

/** Closed supply reasons for nested logical model route members. */
const NestedLogicalRouteUnavailableReasonSchema = z.enum([
  'gateway_disabled',
  'logical_model_unavailable',
]);

/** Ordered concrete route availability; reading this projection performs no upstream request. */
const ConcreteRouteDiagnosticSchema = z
  .object({
    id: z.string().min(1),
    providerProfileId: z.string().min(1),
    providerModel: z.string().min(1),
    available: z.boolean(),
    unavailableReason: RouteUnavailableReasonSchema.nullable(),
  })
  .strict()
  .refine(
    (route) => route.available === (route.unavailableReason === null),
    'Unavailable routes require their supply reason.'
  );

/** Nested Logical Model route member availability; reading this projection performs no upstream request. */
const NestedLogicalRouteDiagnosticSchema = z
  .object({
    id: z.string().min(1),
    logicalModelId: z.string().min(1),
    available: z.boolean(),
    unavailableReason: NestedLogicalRouteUnavailableReasonSchema.nullable(),
  })
  .strict()
  .refine(
    (route) => route.available === (route.unavailableReason === null),
    'Unavailable routes require their supply reason.'
  );

/** Direct chat route member availability (concrete provider target or nested logical reference). */
const LogicalModelRouteDiagnosticSchema = z.union([
  ConcreteRouteDiagnosticSchema,
  NestedLogicalRouteDiagnosticSchema,
]);

/** Effective per-layer chat routing configuration projected on diagnostics.app. */
const LogicalModelRoutingDiagnosticSchema = z
  .object({
    strategy: z.enum(['order', 'manual', 'rotate', 'smart']),
    pick: z.string().min(1).optional(),
  })
  .strict();

/** Coherent partial logical contract, retaining unknown limits and modalities. */
const LogicalModelContractDiagnosticSchema = z
  .object({
    context: z.number().int().positive().nullable(),
    output: z.number().int().positive().nullable(),
    inputModalities: z.array(ModalitySchema).nullable(),
    reasoning: z.boolean().nullable(),
    modelFamilyId: z.string().min(1).nullable().optional(),
  })
  .strict();

/** Provider registry row returned by App Diagnostics. */
export const ProviderRegistryEntrySchema = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    kind: z.string().min(1),
    gatewayCapabilities: GatewayCapabilitiesSchema,
    models: z.array(z.string().min(1)),
    metadataKey: z.string().min(1).optional(),
    subscriptionAccount: z
      .object({
        subscriptionProviderId: z.enum(['openai-codex', 'xai']),
        accountSlotId: z.string().min(1),
      })
      .strict()
      .optional(),
    modelDetails: z.array(ProviderModelDiagnosticSchema).optional(),
    baseUrl: z.string().min(1).optional(),
    defaultModel: z.string().min(1).optional(),
    readiness: z
      .object({
        status: z.string().min(1),
        message: z.string().nullable().optional(),
        checkedAt: z.string().nullable().optional(),
      })
      .strict()
      .optional(),
    localBackend: z
      .object({
        backendId: z.enum(['sherpa-onnx-asr', 'llama-cpp', 'apple-native']),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Strict provider diagnostics response shape returned by NanoCore. */
export const ProvidersDiagnosticsSchema = z
  .object({
    diagnostics: z.array(ProviderDiagnosticSchema),
    registry: z.array(ProviderRegistryEntrySchema),
  })
  .strict();

/** Gateway usage summary returned by App Diagnostics. */
export const GatewayUsageSummarySchema = z
  .object({
    cacheReadTokens: z.number().optional(),
    cacheWriteTokens: z.number().optional(),
    completionTokens: z.number(),
    endpoint: z.enum(['chat_completions', 'responses', 'quick_chat', 'decision']),
    inputTokens: z.number(),
    lastObservedAt: z.string().min(1),
    model: z.string().min(1),
    providerId: z.string().min(1),
    requestCount: z.number(),
    totalTokens: z.number(),
  })
  .strict();

/** Gateway usage snapshot returned by App Diagnostics. */
export const GatewayUsageSnapshotSchema = z
  .object({
    summaries: z.array(GatewayUsageSummarySchema),
  })
  .strict();

/** Secret marker safe for setup diagnostics. */
export const SetupSecretMarkerSchema = z.object({
  configured: z.boolean(),
  marker: z.enum(['none', 'redacted', 'secret-ref']),
  ref: z.string().nullable(),
});

/** Setup diagnostics response schema for diagnostics.setup. */
export const SetupDiagnosticsResponseSchema = z
  .object({
    service: z.literal('nanocore'),
    server: z.object({
      mode: z.enum(['local', 'server']),
      dataRoot: z.literal('configured').nullable(),
      config: z.object({
        schemaVersion: z.number().nullable(),
        defaultAgentId: z.string().nullable(),
      }),
    }),
    providers: z.array(
      z.object({
        id: z.string().min(1),
        displayName: z.string().min(1),
        kind: z.string().min(1),
        vendor: z.string().min(1),
        role: z.enum(['core', 'gateway', 'core+gateway', 'available']),
        defaultModel: z.string().nullable(),
        secret: SetupSecretMarkerSchema,
      })
    ),
    agents: z.array(
      z.object({
        id: z.string().min(1),
        displayName: z.string().min(1),
        readiness: z.object({
          status: z.enum(['ready', 'degraded', 'blocked', 'disabled']),
          reasons: z.array(z.string()),
        }),
        setup: z.object({
          status: z.enum(['ready', 'degraded', 'blocked', 'disabled']),
          deploymentMode: z.string().nullable(),
          logicalModelId: z.string().nullable(),
          diagnostics: z.array(
            z.object({
              code: z.string().min(1),
              message: z.string().min(1),
              severity: z.string().min(1),
              agentId: z.string().min(1),
            })
          ),
        }),
      })
    ),
    runtimeConfig: RuntimeConfigStatusSchema.extend({
      nanoHostTurnCapacity: z
        .object({
          desired: z.number().int().positive(),
          effective: z.number().int().positive().nullable(),
        })
        .optional(),
      nanoHostSandboxCapacity: z
        .object({
          desired: z.number().int().positive().nullable(),
          effective: z.number().int().positive().nullable(),
          machineMax: z.number().int().positive().nullable(),
        })
        .optional(),
    }),
  })
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

const BootReadinessStateSchema = z.enum(['ready', 'degraded', 'failed']);

/** Machine-readable reason for one boot readiness subsystem state. */
export const BootReadinessReasonSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    blocks: z.array(z.string().min(1)),
  })
  .strict();

/** Boot readiness state for one NanoCore subsystem. */
export const BootSubsystemReadinessSchema = z
  .object({
    state: BootReadinessStateSchema,
    reasons: z.array(BootReadinessReasonSchema),
  })
  .strict();

/** Boot readiness projection returned by App Diagnostics. */
export const BootReadinessSnapshotSchema = z
  .object({
    bootId: z.string().min(1),
    acceptingProductWork: z.boolean(),
    overall: BootReadinessStateSchema,
    subsystems: z
      .object({
        config: BootSubsystemReadinessSchema,
        storage: BootSubsystemReadinessSchema,
        policy: BootSubsystemReadinessSchema,
        vault: BootSubsystemReadinessSchema,
        scheduler: BootSubsystemReadinessSchema,
        llmGateway: BootSubsystemReadinessSchema,
        knowledgeIndex: BootSubsystemReadinessSchema,
      })
      .strict(),
  })
  .strict();

/** Sampled NanoCore process memory observation. */
export const ProcessMemorySampleSchema = z
  .object({
    rssBytes: z.number().int().nonnegative(),
    heapUsedBytes: z.number().int().nonnegative(),
    heapTotalBytes: z.number().int().nonnegative(),
  })
  .strict();

/** Nested process.telemetry flags. They describe local configuration only, not successful export. */
export const ProcessTelemetryConfigurationSchema = z
  .object({
    enabled: z.boolean(),
    exportConfigured: z.boolean(),
  })
  .strict();

/** Strict process sample returned by authorized App Diagnostics. */
export const ProcessDiagnosticsSampleSchema = z
  .object({
    observedAt: z.string().datetime(),
    nodeVersion: z.string().min(1),
    uptimeSeconds: z.number().nonnegative(),
    memory: ProcessMemorySampleSchema,
    telemetry: ProcessTelemetryConfigurationSchema,
  })
  .strict();

/**
 * v-prefixed SemVer release tag, including a lowercase prerelease such as v0.1.0-rc.5.
 * The pattern matches the release-preflight tag parser.
 */
const RELEASE_TAG_PATTERN =
  /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9a-z-]*[a-z-][0-9a-z-]*)(?:\.(?:0|[1-9]\d*|[0-9a-z-]*[a-z-][0-9a-z-]*))*)?)$/;

/** Full 40-character lowercase hex source commit. */
const SOURCE_COMMIT_PATTERN = /^[a-f0-9]{40}$/;

const ReleaseTagSchema = z.string().regex(RELEASE_TAG_PATTERN);
const SourceCommitSchema = z.string().regex(SOURCE_COMMIT_PATTERN);

/**
 * Closed core of a present release-identity file.
 *
 * Unknown additive keys are ignored at admission and are not part of this core.
 * A present file carries the exact source commit and an optional release tag. The tag is null for an untagged source build.
 */
export const PresentReleaseIdentitySchema = z.object({
  releaseTag: ReleaseTagSchema.nullable(),
  sourceCommit: SourceCommitSchema,
});

/**
 * Running release identity reported by authorized App Diagnostics.
 *
 * The closed alternatives are an unknown build (both null), or an exact source commit with an optional validated release tag.
 * A tag without its source commit is rejected.
 * Unknown keys are rejected on this producer schema.
 */
export const ReleaseBuildIdentitySchema = z.union([
  z
    .object({
      releaseTag: z.null(),
      sourceCommit: z.null(),
    })
    .strict(),
  z
    .object({
      releaseTag: ReleaseTagSchema.nullable(),
      sourceCommit: SourceCommitSchema,
    })
    .strict(),
]);

/**
 * Known-field reader for a build projection.
 *
 * Unknown additive keys are dropped. A malformed tag, a malformed commit, or a tag without a commit still fails.
 */
const ReleaseBuildIdentityReaderSchema = z.union([
  z.object({
    releaseTag: z.null(),
    sourceCommit: z.null(),
  }),
  PresentReleaseIdentitySchema,
]);

/** Separate observations for service, product admission, helper qualification and maintenance safety. */
export const OperationalReadinessSchema = z
  .object({
    serviceAvailability: z.literal('available'),
    productWork: z.enum(['ready', 'blocked']),
    update: z
      .object({
        state: z.enum(['configured', 'unconfigured']),
        qualification: z.literal('prepare-required'),
      })
      .strict(),
    maintenanceSafety: z
      .object({
        state: z.enum(['idle', 'busy', 'unknown']),
        observation: AppUpdatePreflightResponseSchema.nullable(),
      })
      .strict(),
    executionHost: z
      .object({
        state: z.enum(['ready', 'not-ready', 'unconfigured', 'unknown']),
        observedAt: TimestampSchema.nullable(),
        observationAgeMs: z.number().int().nonnegative().nullable(),
        liveProbe: z.literal(false),
        freshEmpty: z.boolean().nullable(),
      })
      .strict(),
  })
  .strict();

/** Public operational readiness dimensions; stored host observations never imply deployment idleness. */
export type OperationalReadiness = z.infer<typeof OperationalReadinessSchema>;

/**
 * Builds the strict diagnostics.app response schema.
 *
 * The generic parameter keeps the concrete build schema, so callers can read its fields.
 *
 * @param build Release-identity field. The server requires it; an older client tolerates its absence.
 * @returns Strict App Diagnostics response schema.
 */
function appDiagnosticsResponseSchema<T extends z.ZodType>(build: T) {
  return z
    .object({
      service: z.string().min(1),
      boot: BootReadinessSnapshotSchema,
      readiness: OperationalReadinessSchema.optional(),
      process: ProcessDiagnosticsSampleSchema,
      build,
      gateway: z.object({
        status: z.string().min(1),
        endpoints: z.array(z.string().min(1)),
        defaultModelId: z.string().nullable(),
        titleModelId: z.string().nullable(),
        models: z.array(
          z
            .object({
              id: z.string().min(1),
              displayName: z.string().min(1),
              capabilities: z.array(z.string().min(1)),
              modelFamilyId: z.string().min(1).nullable().optional(),
              routing: LogicalModelRoutingDiagnosticSchema.optional(),
              routes: z.array(LogicalModelRouteDiagnosticSchema).optional(),
              contract: LogicalModelContractDiagnosticSchema.optional(),
              reasoningEffortLevels: z.array(ReasoningEffortSchema).optional(),
              contextManagement: z
                .object({
                  type: z.literal('compaction'),
                  compactThreshold: z.number().int().positive(),
                })
                .strict()
                .optional(),
            })
            .strict()
        ),
        usage: GatewayUsageSnapshotSchema.optional(),
        transcription: z
          .object({
            autoFailover: z.boolean(),
            routes: z.array(ConcreteRouteDiagnosticSchema),
          })
          .strict()
          .optional(),
      }),
      providers: ProvidersDiagnosticsSchema,
      capabilities: MetaResponseSchema.shape.capabilities,
      runtimeConfig: RuntimeConfigStatusSchema,
    })
    .strict()
    .superRefine((value, ctx) => {
      addRawSecretIssues(value, ctx, []);
    });
}

/** App-facing diagnostics response schema for diagnostics.app. The server always emits build. */
export const AppDiagnosticsResponseSchema = appDiagnosticsResponseSchema(
  ReleaseBuildIdentitySchema
);

/**
 * Client parse of diagnostics.app.
 *
 * An older server omits build. The server schema stays required; this reader only tolerates that absence.
 */
export const AppDiagnosticsClientResponseSchema = appDiagnosticsResponseSchema(
  ReleaseBuildIdentityReaderSchema.optional()
);

/** Provider diagnostic row returned by App Diagnostics. */
export type ProviderDiagnostic = z.infer<typeof ProviderDiagnosticSchema>;
/** Provider registry row returned by App Diagnostics. */
export type ProviderRegistryEntry = z.infer<typeof ProviderRegistryEntrySchema>;
/** Strict provider diagnostics response shape returned by NanoCore. */
export type ProvidersDiagnostics = z.infer<typeof ProvidersDiagnosticsSchema>;
/** Setup diagnostics response. */
export type SetupDiagnosticsResponse = z.infer<typeof SetupDiagnosticsResponseSchema>;
/** Boot readiness projection returned by App Diagnostics. */
export type BootReadinessSnapshot = z.infer<typeof BootReadinessSnapshotSchema>;
/** Sampled NanoCore process memory observation. */
export type ProcessMemorySample = z.infer<typeof ProcessMemorySampleSchema>;
/** Nested process.telemetry configuration flags. */
export type ProcessTelemetryConfiguration = z.infer<typeof ProcessTelemetryConfigurationSchema>;
/** Strict process sample returned by authorized App Diagnostics. */
export type ProcessDiagnosticsSample = z.infer<typeof ProcessDiagnosticsSampleSchema>;
/** Closed core admitted from a present release-identity file. */
export type PresentReleaseIdentity = z.infer<typeof PresentReleaseIdentitySchema>;
/** Running release identity reported by authorized App Diagnostics. */
export type ReleaseBuildIdentity = z.infer<typeof ReleaseBuildIdentitySchema>;
/** App-facing diagnostics response. */
export type AppDiagnosticsResponse = z.infer<typeof AppDiagnosticsResponseSchema>;

/** Effective native model diagnostics with source-per-leaf values. */
export type ProviderModelDiagnostic = z.infer<typeof ProviderModelDiagnosticSchema>;
