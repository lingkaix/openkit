import {
  ConfigKindIdSchema,
  ExistingConfigReadSetSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema/config-identity';
import {
  AuthoredNativeEnvironmentSchema,
  NativeEnvironmentRecordSchema,
  NativeEnvironmentValuesSchema,
} from '@openkit/config-schema/native-environment';
import { ThreadIdSchema, TimestampSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';

/** Runtime config reload mode selected by the caller. */
export const RuntimeConfigReloadModeSchema = z.enum(['safe', 'strict']);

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
/** Runtime config change summary. */
export type RuntimeConfigChange = z.infer<typeof RuntimeConfigChangeSchema>;
export type RuntimeConfigReloadSummary = z.infer<typeof RuntimeConfigReloadSummarySchema>;
/** Runtime config status. */
export type RuntimeConfigStatus = z.infer<typeof RuntimeConfigStatusSchema>;
/** Runtime config schema catalog response. */
export type RuntimeConfigSchemaCatalogResponse = z.infer<
  typeof RuntimeConfigSchemaCatalogResponseSchema
>;

/** Agent-scoped literal override map; null removes a default, omission restores inheritance. */
const AgentNativeEnvironmentOverridesSchema = AuthoredNativeEnvironmentSchema;
const AgentNativeEnvironmentValuesSchema = NativeEnvironmentValuesSchema;
const AgentNativeEnvironmentIdentitySchema = NativeEnvironmentRecordSchema;

export {
  type ConfigReadSet,
  type ConfigReadSetDependency,
  ConfigReadSetDependencySchema,
  ConfigReadSetSchema,
} from '@openkit/config-schema/config-identity';

export {
  sameConfigReadSet,
  selectReviewedWriteReadSet,
} from './config-read-set.js';

/** Exact configuration revision, reviewed read set, and current verified defaults bound to an ordinary public edit. */
export const UpdateAgentNativeEnvironmentRequestSchema = z
  .object({
    agentId: z.string().min(1),
    expectedReadSet: ExistingConfigReadSetSchema,
    imageDigest: ResourceDigestSchema,
    defaultsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    environment: AgentNativeEnvironmentOverridesSchema,
  })
  .strict();

/** Private administration view; values describe launch configuration rather than process dumps. */
export const AgentNativeEnvironmentResponseSchema = z
  .object({
    agentId: z.string().min(1),
    persistedRevision: z.string().min(1),
    readSet: ExistingConfigReadSetSchema,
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
