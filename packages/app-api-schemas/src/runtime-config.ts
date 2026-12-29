import { ConfigKindIdSchema } from '@openkit/config-schema/config-identity';
import {
  AuthoredNativeEnvironmentSchema,
  NativeEnvironmentRecordSchema,
  NativeEnvironmentValuesSchema,
} from '@openkit/config-schema/native-environment';
import { ThreadIdSchema, TimestampSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import { addRawSecretIssues } from './raw-secrets.js';

/** Runtime config reload mode selected by the caller. */
export const RuntimeConfigReloadModeSchema = z.enum(['safe', 'strict']);

/** Runtime config file kind exposed to the admin UI. */
export const RuntimeConfigFileKindSchema = z.enum([
  'server',
  'gateway',
  'model-catalog',
  'model-preset',
  'internal-role',
  'provider',
  'agent',
  'user',
  'workspace',
  'data-source',
]);

/** Runtime config change category assigned by NanoCore diffing. */
export const RuntimeConfigChangeCategorySchema = z.enum([
  'hot-swappable',
  'session-scoped',
  'restart-required',
  'rejected',
]);

/** Runtime config change action selected by the reload planner. */
export const RuntimeConfigChangeActionSchema = z.enum([
  'applied',
  'deferred',
  'requires-restart',
  'rejected',
]);

/** Redacted runtime config change summary. */
export const RuntimeConfigChangeSchema = z.object({
  path: z.string().min(1),
  category: RuntimeConfigChangeCategorySchema,
  action: RuntimeConfigChangeActionSchema,
  summary: z.string().min(1),
});

/** One-based source range used for editor diagnostics. */
export const RuntimeConfigFileDiagnosticRangeSchema = z.object({
  startLine: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLine: z.number().int().positive(),
  endColumn: z.number().int().positive(),
});

/** Runtime config file diagnostic returned by NanoCore validation. */
export const RuntimeConfigFileDiagnosticSchema = z.object({
  fileId: z.string().min(1),
  severity: z.enum(['error', 'warning', 'info']),
  code: z.string().min(1),
  message: z.string().min(1),
  source: z.string().min(1),
  jsonPath: z.string().min(1).nullable().default(null),
  range: RuntimeConfigFileDiagnosticRangeSchema.nullable().default(null),
});

/** Runtime config file summary returned for the Settings file tree. */
export const RuntimeConfigFileSummarySchema = z.object({
  id: z.string().min(1),
  kind: RuntimeConfigFileKindSchema,
  path: z.string().min(1),
  exists: z.boolean(),
  revision: z.string().min(1).nullable(),
  updatedAt: TimestampSchema.nullable(),
});

/** Runtime config file content returned for source editing. */
export const RuntimeConfigFileSchema = z.object({
  file: RuntimeConfigFileSummarySchema,
  content: z.string(),
});

/** Runtime config file list response payload. */
export const RuntimeConfigFileListResponseSchema = z.object({
  files: z.array(RuntimeConfigFileSummarySchema),
});

/** Runtime config file read response payload. */
export const RuntimeConfigFileReadResponseSchema = RuntimeConfigFileSchema;

/** Runtime config file write request payload. */
export const RuntimeConfigFileWriteRequestSchema = z.object({
  id: z.string().min(1),
  kind: RuntimeConfigFileKindSchema,
  content: z.string().optional(),
  expectedRevision: z.string().min(1).nullable().optional(),
});

/** Exact revision-bound Provider profile removal command; other file kinds are not deletable. */
export const RuntimeConfigFileDeleteRequestSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('provider'),
  expectedRevision: z.string().min(1),
});

/** Exact Provider profile deletion input. */
export type RuntimeConfigFileDeleteRequest = z.infer<typeof RuntimeConfigFileDeleteRequestSchema>;

/** Runtime config file write response payload. */
export const RuntimeConfigFileWriteResponseSchema = z.object({
  file: RuntimeConfigFileSummarySchema,
  diagnostics: z.array(RuntimeConfigFileDiagnosticSchema),
});

/** Redacted runtime config reload warning. */
export const RuntimeConfigReloadWarningSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
});

/** Runtime config reload plan returned by NanoCore. */
export const RuntimeConfigReloadPlanSchema = z.object({
  previousVersion: z.number().int().positive(),
  nextVersion: z.number().int().positive(),
  applied: z.array(RuntimeConfigChangeSchema),
  deferred: z.array(RuntimeConfigChangeSchema),
  requiresRestart: z.array(RuntimeConfigChangeSchema),
  rejected: z.array(RuntimeConfigChangeSchema),
  warnings: z.array(RuntimeConfigReloadWarningSchema),
});

/** Runtime config reload request payload. */
export const RuntimeConfigReloadRequestSchema = z.object({
  dryRun: z.boolean().default(false),
  mode: RuntimeConfigReloadModeSchema.default('safe'),
});

/** Runtime config validation draft file payload. */
export const RuntimeConfigValidationFileSchema = z.object({
  id: z.string().min(1),
  content: z.string(),
});

/** Runtime config validation request payload. */
export const RuntimeConfigValidationRequestSchema = z.object({
  files: z.array(RuntimeConfigValidationFileSchema).default([]),
  mode: RuntimeConfigReloadModeSchema.default('safe'),
});

/** Summary of the latest successful or failed runtime config reload. */
export const RuntimeConfigReloadSummarySchema = z.object({
  at: TimestampSchema,
  mode: RuntimeConfigReloadModeSchema,
  dryRun: z.boolean(),
  previousVersion: z.number().int().positive(),
  currentVersion: z.number().int().positive(),
  status: z.enum(['applied', 'dry-run', 'rejected', 'failed']),
  message: z.string().min(1).nullable().default(null),
});

/** Redacted runtime config status for diagnostics and reload responses. */
export const RuntimeConfigStatusSchema = z.object({
  currentVersion: z.number().int().positive(),
  loadedAt: TimestampSchema,
  lastReload: RuntimeConfigReloadSummarySchema.nullable(),
  lastFailedReload: RuntimeConfigReloadSummarySchema.nullable(),
  pendingRestart: z.array(RuntimeConfigChangeSchema),
});

/** Runtime config reload response payload. */
export const RuntimeConfigReloadResponseSchema = z
  .object({
    status: z.enum(['applied', 'dry-run', 'rejected', 'failed']),
    runtimeConfig: RuntimeConfigStatusSchema,
    plan: RuntimeConfigReloadPlanSchema,
  })
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Runtime config validation response payload. */
export const RuntimeConfigValidationResponseSchema = z
  .object({
    valid: z.boolean(),
    diagnostics: z.array(RuntimeConfigFileDiagnosticSchema),
    plan: RuntimeConfigReloadPlanSchema,
    runtimeConfig: RuntimeConfigStatusSchema,
  })
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Runtime config schema catalog entry exposed to standing configuration editors. */
export const RuntimeConfigSchemaCatalogEntrySchema = z.object({
  kind: ConfigKindIdSchema,
  title: z.string().min(1),
  schema: z.record(z.string(), z.unknown()),
});

/** Runtime config schema catalog response payload. */
export const RuntimeConfigSchemaCatalogResponseSchema = z.object({
  schemas: z.array(RuntimeConfigSchemaCatalogEntrySchema),
});

/** Runtime config reload mode selected by the caller. */
export type RuntimeConfigReloadMode = z.infer<typeof RuntimeConfigReloadModeSchema>;
/** Runtime config file kind exposed to the admin UI. */
export type RuntimeConfigFileKind = z.infer<typeof RuntimeConfigFileKindSchema>;
/** Runtime config change summary. */
export type RuntimeConfigChange = z.infer<typeof RuntimeConfigChangeSchema>;
/** Runtime config file diagnostic. */
export type RuntimeConfigFileDiagnostic = z.infer<typeof RuntimeConfigFileDiagnosticSchema>;
/** Runtime config file summary. */
export type RuntimeConfigFileSummary = z.infer<typeof RuntimeConfigFileSummarySchema>;
/** Runtime config file read model. */
export type RuntimeConfigFile = z.infer<typeof RuntimeConfigFileSchema>;
/** Runtime config file list response. */
export type RuntimeConfigFileListResponse = z.infer<typeof RuntimeConfigFileListResponseSchema>;
/** Runtime config file read response. */
export type RuntimeConfigFileReadResponse = z.infer<typeof RuntimeConfigFileReadResponseSchema>;
/** Runtime config file write request. */
export type RuntimeConfigFileWriteRequest = z.infer<typeof RuntimeConfigFileWriteRequestSchema>;
/** Runtime config file write response. */
export type RuntimeConfigFileWriteResponse = z.infer<typeof RuntimeConfigFileWriteResponseSchema>;
/** Runtime config reload plan. */
export type RuntimeConfigReloadPlan = z.infer<typeof RuntimeConfigReloadPlanSchema>;
/** Runtime config reload request. */
export type RuntimeConfigReloadRequest = z.infer<typeof RuntimeConfigReloadRequestSchema>;
/** Runtime config reload summary. */
export type RuntimeConfigReloadSummary = z.infer<typeof RuntimeConfigReloadSummarySchema>;
/** Runtime config status. */
export type RuntimeConfigStatus = z.infer<typeof RuntimeConfigStatusSchema>;
/** Runtime config reload response. */
export type RuntimeConfigReloadResponse = z.infer<typeof RuntimeConfigReloadResponseSchema>;
/** Runtime config validation request. */
export type RuntimeConfigValidationRequest = z.infer<typeof RuntimeConfigValidationRequestSchema>;
/** Runtime config validation response. */
export type RuntimeConfigValidationResponse = z.infer<typeof RuntimeConfigValidationResponseSchema>;
/** Runtime config schema catalog response. */
export type RuntimeConfigSchemaCatalogResponse = z.infer<
  typeof RuntimeConfigSchemaCatalogResponseSchema
>;

/** Agent-scoped literal override map; null removes a default, omission restores inheritance. */
const AgentNativeEnvironmentOverridesSchema = AuthoredNativeEnvironmentSchema;
const AgentNativeEnvironmentValuesSchema = NativeEnvironmentValuesSchema;
const AgentNativeEnvironmentIdentitySchema = NativeEnvironmentRecordSchema;

/** One reviewed dependency head returned by the Core configuration dependency resolver (identity and revision/digest only; never raw values or secrets). */
export const ConfigReadSetDependencySchema = z
  .object({
    kind: z.string().min(1),
    target: z.string().min(1),
    status: z.enum([
      'resolved',
      'retained-unavailable',
      'dependent-unavailable',
      'initial-provision',
    ]),
    revisionId: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .nullable()
      .optional(),
    digest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .nullable()
      .optional(),
    detail: z.string().min(1).optional(),
  })
  .strict();

/** Shared reviewed read set binding target revision, read-time installation generation, and exact resolved dependency heads. */
export const ConfigReadSetSchema = z
  .object({
    expectedRevision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    targetGeneration: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    dependencies: z.array(ConfigReadSetDependencySchema),
  })
  .strict();

export type ConfigReadSetDependency = z.infer<typeof ConfigReadSetDependencySchema>;
export type ConfigReadSet = z.infer<typeof ConfigReadSetSchema>;

/** Exact equality check for two server-returned configuration read sets (no raw values or secrets). */
export function sameConfigReadSet(
  left: ConfigReadSet | undefined,
  right: ConfigReadSet | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.expectedRevision !== right.expectedRevision ||
    left.targetGeneration !== right.targetGeneration ||
    left.dependencies.length !== right.dependencies.length
  ) {
    return false;
  }
  for (let i = 0; i < left.dependencies.length; i += 1) {
    const a = left.dependencies[i]!;
    const b = right.dependencies[i]!;
    if (
      a.kind !== b.kind ||
      a.target !== b.target ||
      a.status !== b.status ||
      (a.revisionId ?? undefined) !== (b.revisionId ?? undefined) ||
      (a.digest ?? undefined) !== (b.digest ?? undefined) ||
      (a.detail ?? undefined) !== (b.detail ?? undefined)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Selects the reviewed read set to freeze on a single-entity write without ever substituting a
 * newer read for what the caller reviewed. If `config.validate` confirms the current target and
 * dependencies still match `baseReadSet`, its resolved candidate dependencies bind intentional
 * route edits; otherwise the original `baseReadSet` is preserved verbatim so Core refuses drift.
 */
export function selectReviewedWriteReadSet(
  baseReadSet: ConfigReadSet | undefined,
  checked: {
    readonly currentReadSet?: ConfigReadSet | undefined;
    readonly readSet?: ConfigReadSet | undefined;
  }
): ConfigReadSet | undefined {
  if (!baseReadSet) return undefined;
  if (
    checked.currentReadSet &&
    checked.readSet &&
    sameConfigReadSet(baseReadSet, checked.currentReadSet)
  ) {
    return {
      expectedRevision: baseReadSet.expectedRevision,
      targetGeneration: baseReadSet.targetGeneration,
      dependencies: checked.readSet.dependencies,
    };
  }
  return baseReadSet;
}

/** Exact configuration revision, reviewed read set, and current verified defaults bound to an ordinary public edit. */
export const UpdateAgentNativeEnvironmentRequestSchema = z
  .object({
    fileId: z.string().min(1),
    expectedRevision: z.string().min(1),
    readSet: ConfigReadSetSchema.optional(),
    imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    defaultsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    environment: AgentNativeEnvironmentOverridesSchema,
  })
  .strip();

/** Private administration view; values describe launch configuration rather than process dumps. */
export const AgentNativeEnvironmentResponseSchema = z
  .object({
    agentId: z.string().min(1),
    fileId: z.string().min(1),
    persistedRevision: z.string().min(1),
    readSet: ConfigReadSetSchema.optional(),
    defaults: AgentNativeEnvironmentValuesSchema,
    overrides: AgentNativeEnvironmentOverridesSchema,
    managedNames: z.array(z.string()),
    desired: AgentNativeEnvironmentIdentitySchema,
    reload: z
      .object({
        matchesDesired: z.boolean(),
        snapshotVersion: z.number().int().nonnegative(),
      })
      .strip(),
    applied: z.array(
      z
        .object({
          workspaceId: WorkspaceIdSchema,
          threadId: ThreadIdSchema,
          state: z.enum(['acknowledged', 'pending', 'unknown']),
          environment: AgentNativeEnvironmentIdentitySchema.nullable(),
          matchesDesired: z.boolean(),
        })
        .strip()
    ),
    sharedAgentImpact: z.literal('All later Turns using this Agent.'),
  })
  .strip();

export type UpdateAgentNativeEnvironmentRequest = z.infer<
  typeof UpdateAgentNativeEnvironmentRequestSchema
>;
export type AgentNativeEnvironmentResponse = z.infer<typeof AgentNativeEnvironmentResponseSchema>;
