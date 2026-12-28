import {
  AuditEventIdSchema,
  PolicyDocumentV1Schema,
  RETAINED_FORMAT_VERSION,
  ReasoningEffortSchema,
  UserIdSchema,
  VaultGrantIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import {
  AuthoredNativeEnvironmentSchema,
  isProtectedNativeEnvironmentName,
} from '@openkit/worker-protocol';
import { z } from 'zod';
import { ConnectorEntrySchema, ConnectorVersionSchema } from './action-declaration.js';
import { AuthoredAgentMcpEntrySchema, AuthoredAgentSkillEntrySchema } from './agent.js';
import {
  AgentEnvironmentBinarySchema,
  AgentEnvironmentBuildEgressSchema,
  AgentEnvironmentCredentialDeclarationSchema,
  AgentEnvironmentCredentialRequirementSchema,
  AgentEnvironmentDockerfileInputSchema,
  EMPTY_BUILD_CONTEXT_DIGEST,
  EMPTY_BUILD_CONTEXT_REF,
  WorkerGovernanceBackendCapabilitySchema,
  WorkerGovernanceBackendKindSchema,
  WorkerSandboxAccessSchema,
} from './agent-environment.js';
import { ClosedAuthorityExtensionEnvelopeSchema } from './boot.js';
import { SECRET_SHAPED_BUILD_ARGUMENT_PATTERN } from './build-argument-pattern.js';
import {
  GATEWAY_MAX_NESTED_PLAN_ENTRIES,
  GATEWAY_ROUTING_FEATURE,
  GatewayRoutingStrategySchema,
  isGatewayLogicalRouteMember,
} from './gateway.js';
import {
  ASSISTANT_RUN_DEADLINE_MS,
  INTERNAL_ROLE_PROFILE_WRITE_MINIMUM_DEADLINE_MS,
  KNOWLEDGE_MANAGER_RUN_DEADLINE_MS,
} from './internal-role.js';
import { KnowledgeMaintenanceSchema } from './knowledge-maintenance.js';
import { KnowledgeMountsSchema } from './knowledge-mounts.js';
import {
  canonicalPresetModel,
  GATEWAY_PRESET_TIER_IDS,
  isGatewayPresetTierId,
  ModelPresetTiersSchema,
  SUBSCRIPTION_PAID_VENDOR_PAIRS,
} from './model-presets.js';
import { LocalBackendIdSchema, ProviderKindSchema } from './provider.js';
import { StaticProviderAccessShapeSchema } from './provider-access-shapes.js';
import {
  ProviderSubscriptionAccountSlotIdSchema,
  resolveProviderSubscriptionFamily,
  type SubscriptionProviderId,
  SubscriptionProviderIdSchema,
} from './provider-subscription.js';
import {
  CatalogProducerSchema,
  LightAppDefinitionEntryRecordSchema,
  LightAppDefinitionPinRecordSchema,
  LightAppDefinitionVersionRecordSchema,
  McpBindingRecordSchema,
  McpConfigVersionRecordSchema,
  McpEntryRecordSchema,
  PluginEntryRecordSchema,
  PluginInstallationRecordSchema,
  PluginVersionRecordSchema,
  ResourceCatalogIdSchema,
  ResourceDigestSchema,
  ResourceInventoryEntrySchema,
  SkillEntryRecordSchema,
  SkillPinRecordSchema,
} from './resource-catalog.js';
import {
  AuthoredConfigRequiredFeaturesSchema,
  authoredConfigRequiredFeaturesSchema,
  isRegisteredRequiredFeature,
} from './schema-evolution.js';
import { SecurityConfigSchema } from './security.js';
import {
  DEFAULT_NATIVE_LOG_MAX_BYTES,
  NativeLogMaxBytesSchema,
  OpenKitAppUpdateConfigSchema,
  OpenKitAuthConfigSchema,
  OpenKitConfigDefaultsSchema,
  OpenKitCorsSchema,
} from './server.js';
import { WorkspaceSlotKindSchema } from './session-workspace.js';
import {
  requireCredentialFreeHttpsGitLocator,
  WorkspaceDataSourceAccessSchema,
  WorkspaceDataSourceKindSchema,
  WorkspaceDataSourceSensitivitySchema,
} from './source-catalog.js';
import { OPENKIT_TREE_DIGEST_FORMAT } from './tree-digest.js';
import { WorkspaceCredentialBindingSchema, WorkspaceRootSchema } from './workspace.js';
import {
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspacePolicyDocumentSchema,
} from './workspace-resource-policy.js';

/** Hard per-extension UTF-8 byte cap before decoding and on serialization (S2/S3 §4.1). */
export const CONFIG_EXTENSION_MAX_BYTES = 16 * 1024;

const FORBIDDEN_NESTED_EXTENSION_KEYS = new Set([
  'requiredFeatures',
  'required_features',
  'extensions',
  'extensions_json',
]);

const HttpOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  }, 'Expected an exact HTTP or HTTPS origin.');

/**
 * Versioned descriptive extension envelope (`schemaVersion: 1` plus unknown additive descriptive
 * members preserved on rewrite and rejected if carrying nested `requiredFeatures` or `extensions`).
 */
export const DescriptiveExtensionEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
  })
  .catchall(z.unknown())
  .superRefine((value, ctx) => {
    const checkNested = (node: unknown, path: Array<string | number>, isRoot: boolean): void => {
      if (Array.isArray(node)) {
        for (const [idx, item] of node.entries()) checkNested(item, [...path, idx], false);
        return;
      }
      if (!node || typeof node !== 'object') return;
      for (const [key, child] of Object.entries(node)) {
        if (isRoot && key === 'schemaVersion') continue;
        if (FORBIDDEN_NESTED_EXTENSION_KEYS.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, key],
            message: `Forbidden nested extension member "${key}".`,
          });
        }
        checkNested(child, [...path, key], false);
      }
    };
    checkNested(value, [], true);
  });

/** Closed scope kinds owning standing configuration revisions (S2 §4.6). */
export const ConfigScopeKindSchema = z.enum(['server', 'workspace', 'user']);
export type ConfigScopeKind = z.infer<typeof ConfigScopeKindSchema>;

/** Closed registered standing configuration kind identifiers (S2 §4.7). */
export const CONFIG_KIND_IDS = [
  'policy',
  'server.runtime',
  'gateway',
  'model-presets',
  'model-catalog',
  'provider',
  'subscription',
  'local-ai',
  'agent',
  'internal-roles',
  'workspace.settings',
  'workspace.data-sources',
  'user.preferences',
  'supply.catalog',
] as const;

export const ConfigKindIdSchema = z.enum(CONFIG_KIND_IDS);
export type ConfigKindId = z.infer<typeof ConfigKindIdSchema>;

/** Closed activation horizons governing when committed edits take effect (S2 §4.8). */
export const ConfigActivationHorizonSchema = z.enum([
  'immediate',
  'turn-admission',
  'sandbox-quiescence',
  'process-restart',
]);
export type ConfigActivationHorizon = z.infer<typeof ConfigActivationHorizonSchema>;

/** Authority classification determining whether unknown keys fail closed or preserve with warning. */
export type ConfigAuthorityClass = 'authority' | 'descriptive';

/** Complete four-part key identifying one standing configuration entity (S2 §4.6). */
export const ConfigEntityKeySchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    kind: ConfigKindIdSchema,
    instanceId: z.string().min(1),
  })
  .strict()
  .superRefine((key, ctx) => {
    if (key.scopeKind === 'server' && key.ownerId !== 'server') {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'Server scope ownerId must be "server".',
      });
    }
    if (key.scopeKind === 'workspace' && !WorkspaceIdSchema.safeParse(key.ownerId).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'Workspace scope ownerId must be a valid Workspace ID.',
      });
    }
    if (key.scopeKind === 'user' && !UserIdSchema.safeParse(key.ownerId).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'User scope ownerId must be a valid User ID.',
      });
    }
    const meta = CONFIG_KIND_METADATA[key.kind];
    if (!meta.supportedScopes.includes(key.scopeKind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['scopeKind'],
        message: `Configuration kind "${key.kind}" is not valid for scope "${key.scopeKind}".`,
      });
    }
    if (meta.singleton && key.instanceId !== 'default') {
      ctx.addIssue({
        code: 'custom',
        path: ['instanceId'],
        message: `Singleton configuration kind "${key.kind}" requires instanceId "default".`,
      });
    }
  });
export type ConfigEntityKey = z.infer<typeof ConfigEntityKeySchema>;

/**
 * Canonical length-prefixed framing for a `(subscriptionProviderId, accountSlotId)` instance key.
 * Never splits identifiers on punctuation (S2 §4.6).
 */
export function formatSubscriptionInstanceId(
  subscriptionProviderId: SubscriptionProviderId,
  accountSlotId: string
): string {
  const provider = SubscriptionProviderIdSchema.parse(subscriptionProviderId);
  const slot = ProviderSubscriptionAccountSlotIdSchema.parse(accountSlotId);
  return `${provider.length}:${provider}:${slot}`;
}

/** Parses a canonical length-prefixed subscription instance key without splitting on punctuation. */
export function parseSubscriptionInstanceId(instanceId: string): {
  readonly subscriptionProviderId: SubscriptionProviderId;
  readonly accountSlotId: string;
} {
  const firstColon = instanceId.indexOf(':');
  if (firstColon <= 0) {
    throw new Error(`Invalid subscription instance ID: ${instanceId}`);
  }
  const lenStr = instanceId.slice(0, firstColon);
  if (!/^[1-9][0-9]*$/.test(lenStr)) {
    throw new Error(`Invalid subscription instance length prefix: ${instanceId}`);
  }
  const providerLen = Number(lenStr);
  const providerStart = firstColon + 1;
  const providerEnd = providerStart + providerLen;
  if (providerEnd >= instanceId.length || instanceId[providerEnd] !== ':') {
    throw new Error(`Malformed subscription instance ID framing: ${instanceId}`);
  }
  const rawProvider = instanceId.slice(providerStart, providerEnd);
  const rawSlot = instanceId.slice(providerEnd + 1);
  return {
    subscriptionProviderId: SubscriptionProviderIdSchema.parse(rawProvider),
    accountSlotId: ProviderSubscriptionAccountSlotIdSchema.parse(rawSlot),
  };
}

/** Static metadata table for every S2 registered configuration kind. */
export const CONFIG_KIND_METADATA: Readonly<
  Record<
    ConfigKindId,
    {
      readonly supportedScopes: readonly ConfigScopeKind[];
      readonly singleton: boolean;
      readonly removable: boolean;
      readonly authorityClass: ConfigAuthorityClass;
      readonly documentVersion: 1 | 2;
      readonly defaultHorizon: ConfigActivationHorizon;
    }
  >
> = {
  policy: {
    supportedScopes: ['server', 'workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  'server.runtime': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  gateway: {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'model-presets': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'model-catalog': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  provider: {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'immediate',
  },
  subscription: {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  'local-ai': {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  agent: {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
  'internal-roles': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'workspace.settings': {
    supportedScopes: ['workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
  'workspace.data-sources': {
    supportedScopes: ['workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
  'user.preferences': {
    supportedScopes: ['user'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'supply.catalog': {
    supportedScopes: ['server', 'workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
};

// ---------------------------------------------------------------------------
// 1. server.runtime/default (v1, authority-bearing closed core)
// ---------------------------------------------------------------------------

/** Mutable server runtime capacities for NanoHost (distinct from boot listener/slot wiring). */
export const ServerRuntimeNanoHostCapsSchema = z
  .object({
    maxActiveTurnsPerSandbox: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    maxSandboxes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();

/** Mutable server HTTP/CORS/reserve runtime settings (excludes bind host/port). */
export const ServerRuntimeHttpConfigSchema = z
  .object({
    fileReserveBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    cors: OpenKitCorsSchema.optional(),
    publicBaseUrl: HttpOriginSchema.optional(),
  })
  .strict();

/** Mutable server work data capture settings (excludes Policy mediation). */
export const ServerRuntimeWorkDataCaptureSchema = z
  .object({
    value: z.enum(['off', 'on']).default('on'),
    nativeLogMaxBytes: NativeLogMaxBytesSchema.default(DEFAULT_NATIVE_LOG_MAX_BYTES),
  })
  .strict();

/**
 * Standing Server runtime configuration (`server.runtime/default`).
 * Excludes boot wiring (`mode`, `server.bind`, `vault`, `nanohost.bind/slots`), `policy.mediation`,
 * duplicate `defaultKnowledgeBaseId`, and retired `channels.discord`.
 */
export const ServerRuntimeConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    auth: OpenKitAuthConfigSchema.optional(),
    server: ServerRuntimeHttpConfigSchema.optional(),
    defaults: OpenKitConfigDefaultsSchema.optional(),
    workDataCapture: ServerRuntimeWorkDataCaptureSchema.optional(),
    security: SecurityConfigSchema.optional(),
    appUpdate: OpenKitAppUpdateConfigSchema.optional(),
    nanohost: ServerRuntimeNanoHostCapsSchema.optional(),
    knowledgeMounts: KnowledgeMountsSchema.optional(),
    knowledgeMaintenance: KnowledgeMaintenanceSchema.optional(),
  })
  .strict();

export type ServerRuntimeConfigV1 = z.infer<typeof ServerRuntimeConfigV1Schema>;

// ---------------------------------------------------------------------------
// 2. gateway/default (v1, authority-bearing closed core)
// ---------------------------------------------------------------------------

const StrictGatewayConcreteRouteMemberSchema = z
  .object({
    id: z.string().min(1),
    providerProfileId: z.string().min(1),
    providerModel: z.string().min(1),
    logicalModelId: z.never().optional(),
  })
  .strict();

const StrictGatewayLogicalRouteMemberSchema = z
  .object({
    id: z.string().min(1),
    logicalModelId: z.string().min(1),
    providerProfileId: z.never().optional(),
    providerModel: z.never().optional(),
  })
  .strict();

const StrictGatewayRouteMemberSchema = z.union([
  StrictGatewayConcreteRouteMemberSchema,
  StrictGatewayLogicalRouteMemberSchema,
]);

const StrictGatewayContextManagementSchema = z
  .object({
    type: z.literal('compaction'),
    compactThreshold: z.number().int().positive(),
  })
  .strict();

const StrictGatewayChatRoutingSchema = z
  .object({
    strategy: GatewayRoutingStrategySchema.optional(),
    pick: z.string().min(1).optional(),
    autoFailover: z.never().optional(),
  })
  .strict();

const StrictGatewayTranscriptionRoutingSchema = z
  .object({
    autoFailover: z.boolean(),
  })
  .strict();

const StrictGatewayLogicalModelSchema = z
  .object({
    id: z.string().min(1),
    displayName: z.string().trim().min(1),
    routing: StrictGatewayChatRoutingSchema.optional(),
    contextManagement: z.array(StrictGatewayContextManagementSchema).length(1),
    routes: z.union([z.literal('preset'), z.array(StrictGatewayRouteMemberSchema)]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.routes === 'preset') {
      if (!isGatewayPresetTierId(value.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Preset routes are only permitted for preset tiers (${GATEWAY_PRESET_TIER_IDS.join(', ')}), not "${value.id}".`,
          path: ['routes'],
        });
      }
      if (value.routing?.pick !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'routing.pick requires an explicit routes array.',
          path: ['routing', 'pick'],
        });
      }
      return;
    }
    const seen = new Set<string>();
    for (const [idx, member] of value.routes.entries()) {
      if (seen.has(member.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate route id: ${member.id}.`,
          path: ['routes', idx, 'id'],
        });
      }
      seen.add(member.id);
    }
    if (value.routing?.pick !== undefined) {
      if (value.routing.strategy !== 'manual') {
        ctx.addIssue({
          code: 'custom',
          message: 'routing.pick is only permitted when routing.strategy is "manual".',
          path: ['routing', 'pick'],
        });
      } else if (!value.routes.some((member) => member.id === value.routing!.pick)) {
        ctx.addIssue({
          code: 'custom',
          message: `routing.pick must name a direct route member: ${value.routing.pick}.`,
          path: ['routing', 'pick'],
        });
      }
    }
  });

const StrictGatewayTranscriptionSchema = z
  .object({
    routing: StrictGatewayTranscriptionRoutingSchema.optional(),
    routes: z.array(StrictGatewayConcreteRouteMemberSchema).min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [idx, member] of value.routes.entries()) {
      if (seen.has(member.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate route id: ${member.id}.`,
          path: ['routes', idx, 'id'],
        });
      }
      seen.add(member.id);
    }
  });

/** Strict closed-core standing Gateway configuration (`gateway/default`). */
export const GatewayConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: authoredConfigRequiredFeaturesSchema([GATEWAY_ROUTING_FEATURE]).superRefine(
      (features, ctx) => {
        if (!features.includes(GATEWAY_ROUTING_FEATURE)) {
          ctx.addIssue({
            code: 'custom',
            message: `Gateway configuration requires requiredFeatures to include "${GATEWAY_ROUTING_FEATURE}".`,
          });
        }
      }
    ),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    enabled: z.boolean().default(true),
    defaultLogicalModelId: z.string().min(1).optional(),
    titleLogicalModelId: z.string().min(1).optional(),
    logicalModels: z.array(StrictGatewayLogicalModelSchema).default([]),
    providerAccessShapes: z.array(StaticProviderAccessShapeSchema).optional(),
    transcription: StrictGatewayTranscriptionSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const [idx, model] of value.logicalModels.entries()) {
      if (ids.has(model.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate logical model id: ${model.id}.`,
          path: ['logicalModels', idx, 'id'],
        });
      }
      ids.add(model.id);
    }
    if (value.providerAccessShapes) {
      const shapeIds = new Set<string>();
      for (const [idx, shape] of value.providerAccessShapes.entries()) {
        if (shapeIds.has(shape.id)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate provider access shape id: ${shape.id}.`,
            path: ['providerAccessShapes', idx, 'id'],
          });
        }
        shapeIds.add(shape.id);
      }
    }
    if (value.defaultLogicalModelId && !ids.has(value.defaultLogicalModelId)) {
      ctx.addIssue({
        code: 'custom',
        message: `Default logical model is not declared: ${value.defaultLogicalModelId}.`,
        path: ['defaultLogicalModelId'],
      });
    }
    if (value.titleLogicalModelId && !ids.has(value.titleLogicalModelId)) {
      ctx.addIssue({
        code: 'custom',
        message: `Title logical model is not declared: ${value.titleLogicalModelId}.`,
        path: ['titleLogicalModelId'],
      });
    }
    // Check references, cycles, and nested plan bound.
    const byId = new Map(value.logicalModels.map((model, index) => [model.id, { model, index }]));
    for (const [mIdx, model] of value.logicalModels.entries()) {
      if (!Array.isArray(model.routes)) continue;
      for (const [rIdx, member] of model.routes.entries()) {
        if (isGatewayLogicalRouteMember(member) && !byId.has(member.logicalModelId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Referenced logical model is not declared: ${member.logicalModelId}.`,
            path: ['logicalModels', mIdx, 'routes', rIdx, 'logicalModelId'],
          });
        }
      }
    }
    const visitState = new Map<string, 0 | 1 | 2>();
    const visit = (id: string): void => {
      const entry = byId.get(id);
      if (!entry || !Array.isArray(entry.model.routes)) {
        visitState.set(id, 2);
        return;
      }
      visitState.set(id, 1);
      for (const [rIdx, member] of entry.model.routes.entries()) {
        if (!isGatewayLogicalRouteMember(member) || !byId.has(member.logicalModelId)) continue;
        const st = visitState.get(member.logicalModelId) ?? 0;
        if (st === 1) {
          ctx.addIssue({
            code: 'custom',
            message: `Cyclic logical model reference: ${id} -> ${member.logicalModelId}.`,
            path: ['logicalModels', entry.index, 'routes', rIdx, 'logicalModelId'],
          });
        } else if (st === 0) {
          visit(member.logicalModelId);
        }
      }
      visitState.set(id, 2);
    };
    for (const model of value.logicalModels) {
      if ((visitState.get(model.id) ?? 0) === 0) visit(model.id);
    }
    const overLimit = GATEWAY_MAX_NESTED_PLAN_ENTRIES + 1;
    const expanded = new Map<string, number>();
    const countEntries = (id: string, stack: Set<string>): number | null => {
      const cached = expanded.get(id);
      if (cached !== undefined) return cached;
      if (stack.has(id)) return null;
      const entry = byId.get(id);
      if (!entry) return 0;
      if (!Array.isArray(entry.model.routes)) {
        expanded.set(id, 1);
        return 1;
      }
      stack.add(id);
      let total = 0;
      for (const member of entry.model.routes) {
        if (isGatewayLogicalRouteMember(member)) {
          if (!byId.has(member.logicalModelId)) continue;
          const child = countEntries(member.logicalModelId, stack);
          if (child === null) {
            stack.delete(id);
            return null;
          }
          total = Math.min(overLimit, total + Math.max(1, child));
        } else {
          total = Math.min(overLimit, total + 1);
        }
        if (total >= overLimit) break;
      }
      stack.delete(id);
      expanded.set(id, total);
      return total;
    };
    for (const [mIdx, model] of value.logicalModels.entries()) {
      if (!Array.isArray(model.routes) || !model.routes.some(isGatewayLogicalRouteMember)) continue;
      const c = countEntries(model.id, new Set());
      if (c !== null && c > GATEWAY_MAX_NESTED_PLAN_ENTRIES) {
        ctx.addIssue({
          code: 'custom',
          message: `Logical model "${model.id}" expands to more than ${GATEWAY_MAX_NESTED_PLAN_ENTRIES} route entries.`,
          path: ['logicalModels', mIdx, 'routes'],
        });
      }
    }
  });

export type GatewayConfigV1 = z.infer<typeof GatewayConfigV1Schema>;

// ---------------------------------------------------------------------------
// 3. model-presets/default (v1, descriptive extension)
// ---------------------------------------------------------------------------

/** Standing model presets configuration (`model-presets/default`). */
export const ModelPresetsConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    tiers: ModelPresetTiersSchema,
    extensions: DescriptiveExtensionEnvelopeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const tier of GATEWAY_PRESET_TIER_IDS) {
      const seen = new Set<string>();
      const paidByKey = new Map<string, number>();
      for (const [index, entry] of value.tiers[tier].entries()) {
        const canonical = canonicalPresetModel(entry.provider, entry.model);
        const key = `${entry.provider}\0${canonical}`;
        if (seen.has(key)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate preset entry for ${entry.provider}/${canonical} in tier "${tier}".`,
            path: ['tiers', tier, index],
          });
          continue;
        }
        seen.add(key);
        const paidVendor = Object.hasOwn(SUBSCRIPTION_PAID_VENDOR_PAIRS, entry.provider)
          ? SUBSCRIPTION_PAID_VENDOR_PAIRS[entry.provider]
          : undefined;
        if (paidVendor) {
          if (paidByKey.has(`${paidVendor}\0${canonical}`)) {
            ctx.addIssue({
              code: 'custom',
              message: `Subscription entry ${entry.provider}/${entry.model} must appear before paid ${paidVendor} entry in tier "${tier}".`,
              path: ['tiers', tier, index],
            });
          }
        } else {
          const paidKey = `${entry.provider}\0${canonical}`;
          if (!paidByKey.has(paidKey)) paidByKey.set(paidKey, index);
        }
      }
    }
  });

export type ModelPresetsConfigV1 = z.infer<typeof ModelPresetsConfigV1Schema>;

// ---------------------------------------------------------------------------
// 4. model-catalog/default (v1, descriptive extension)
// ---------------------------------------------------------------------------

const CatalogKeySchema = z
  .string()
  .min(1)
  .refine((v) => v.trim().length > 0, 'Catalog keys must be nonblank.');

const ModelModalitySchema = z.enum(['audio', 'image', 'pdf', 'text', 'video']);

const StrictProviderReasoningOptionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('toggle') }).strict(),
  z.object({ type: z.literal('effort'), values: z.array(z.string()) }).strict(),
]);

/** Strict per-model metadata override entry (no credential carrier). */
export const StrictModelMetadataEntrySchema = z
  .object({
    secretRef: z.never().optional(),
    attachment: z.boolean().optional(),
    cost: z
      .object({
        cache_read: z.number().finite().nonnegative().optional(),
        cache_write: z.number().finite().nonnegative().optional(),
        input: z.number().finite().nonnegative().optional(),
        output: z.number().finite().nonnegative().optional(),
      })
      .strict()
      .optional(),
    family: z.string().min(1).optional(),
    limit: z
      .object({
        context: z.number().int().positive().optional(),
        output: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    modalities: z
      .object({
        input: z.array(ModelModalitySchema).optional(),
        output: z.array(ModelModalitySchema).optional(),
      })
      .strict()
      .optional(),
    reasoning: z.boolean().optional(),
    reasoning_options: z.array(StrictProviderReasoningOptionSchema).optional(),
    temperature: z.boolean().optional(),
    tool_call: z.boolean().optional(),
  })
  .strict();

export type StrictModelMetadataEntry = z.infer<typeof StrictModelMetadataEntrySchema>;

/** Standing deployment model catalog (`model-catalog/default`). */
export const ModelCatalogConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    providers: z.record(
      CatalogKeySchema,
      z
        .object({
          models: z.record(CatalogKeySchema, StrictModelMetadataEntrySchema),
        })
        .strict()
    ),
    extensions: DescriptiveExtensionEnvelopeSchema.optional(),
  })
  .strict();

export type ModelCatalogConfigV1 = z.infer<typeof ModelCatalogConfigV1Schema>;

// ---------------------------------------------------------------------------
// 5. provider/<id> (v2, authority-bearing closed core, credentialSource lifted)
// ---------------------------------------------------------------------------

/** Closed credential source union lifted out of `extensions.openkit` into Provider v2 core (§4.7). */
export const ProviderCredentialSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('vault-key'), secretRef: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.literal('subscription'),
      subscriptionProviderId: SubscriptionProviderIdSchema,
      accountSlotId: ProviderSubscriptionAccountSlotIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('local-backend'),
      backendId: LocalBackendIdSchema,
    })
    .strict(),
]);

export type ProviderCredentialSource = z.infer<typeof ProviderCredentialSourceSchema>;

/**
 * Standing Provider profile document (`provider/<id>`, schemaVersion 2).
 * Replaces `extensions.openkit.{subscriptionAccount,localBackend}` with typed core `credentialSource`,
 * rejects `readiness`, raw keys/tokens, credential-bearing URLs, extraBody/extraHeaders, and unknown keys.
 */
export const ProviderConfigV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    id: z.string().min(1),
    kind: ProviderKindSchema,
    category: z.string().min(1).optional(),
    vendor: z.string().min(1).optional(),
    displayName: z.string().min(1),
    baseUrl: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password;
      }, 'Provider base URL must not contain credentials.')
      .optional(),
    defaultModel: z.string().min(1).optional(),
    models: z.array(z.string().min(1)).min(1),
    modelMetadata: z.record(z.string().min(1), StrictModelMetadataEntrySchema).optional(),
    credentialSource: ProviderCredentialSourceSchema,
    // Explicitly forbidden carriers so errors name them clearly.
    readiness: z.never().optional(),
    apiKey: z.never().optional(),
    clientSecret: z.never().optional(),
    secret: z.never().optional(),
    token: z.never().optional(),
    extraBody: z.never().optional(),
    extraHeaders: z.never().optional(),
  })
  .strict()
  .superRefine((profile, ctx) => {
    const seenModels = new Set<string>();
    for (const [idx, modelId] of profile.models.entries()) {
      if (seenModels.has(modelId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate model ID in provider profile: ${modelId}.`,
          path: ['models', idx],
        });
      }
      seenModels.add(modelId);
    }
    if (profile.defaultModel !== undefined && !seenModels.has(profile.defaultModel)) {
      ctx.addIssue({
        code: 'custom',
        message: `defaultModel is not in the provider model list: ${profile.defaultModel}.`,
        path: ['defaultModel'],
      });
    }
    for (const modelId of Object.keys(profile.modelMetadata ?? {})) {
      if (!seenModels.has(modelId)) {
        ctx.addIssue({
          code: 'custom',
          message: `modelMetadata key is not in the provider model list: ${modelId}.`,
          path: ['modelMetadata', modelId],
        });
      }
    }

    let subscriptionFamily: SubscriptionProviderId | null = null;
    try {
      subscriptionFamily = resolveProviderSubscriptionFamily(profile);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'Provider vendor and id select conflicting subscription families.',
        path: ['vendor'],
      });
      return;
    }

    if (profile.kind === 'oauth' && subscriptionFamily) {
      if (profile.credentialSource.kind !== 'subscription') {
        ctx.addIssue({
          code: 'custom',
          message:
            'Supported subscription OAuth profiles require credentialSource.kind = "subscription".',
          path: ['credentialSource'],
        });
      } else if (profile.credentialSource.subscriptionProviderId !== subscriptionFamily) {
        ctx.addIssue({
          code: 'custom',
          message: `Subscription credentialSource provider "${profile.credentialSource.subscriptionProviderId}" does not match profile family "${subscriptionFamily}".`,
          path: ['credentialSource', 'subscriptionProviderId'],
        });
      }
      if (profile.baseUrl !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'Subscription OAuth profiles must not declare baseUrl.',
          path: ['baseUrl'],
        });
      }
    } else if (profile.credentialSource.kind === 'subscription') {
      ctx.addIssue({
        code: 'custom',
        message: 'Subscription credentialSource requires a supported OAuth provider family.',
        path: ['credentialSource'],
      });
    }

    if (profile.credentialSource.kind === 'local-backend' && profile.kind !== 'local') {
      ctx.addIssue({
        code: 'custom',
        message: 'local-backend credentialSource requires a local provider.',
        path: ['credentialSource'],
      });
    }
  });

export type ProviderConfigV2 = z.infer<typeof ProviderConfigV2Schema>;

// ---------------------------------------------------------------------------
// 6. subscription/<pair> (v1, descriptive preferences; operational status lives in SQL)
// ---------------------------------------------------------------------------

/** Standing preferences for one provider-subscription slot (`subscription/<pair>`). */
export const SubscriptionAccountConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    subscriptionProviderId: SubscriptionProviderIdSchema,
    accountSlotId: ProviderSubscriptionAccountSlotIdSchema,
    displayName: z.string().min(1).max(256).optional(),
    codexAutoUseWeeklyReset: z.boolean().optional(),
    codexAutoUseExpiringReset: z.boolean().optional(),
    codexUseCredits: z.boolean().optional(),
    extensions: DescriptiveExtensionEnvelopeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const key of [
      'codexAutoUseWeeklyReset',
      'codexAutoUseExpiringReset',
      'codexUseCredits',
    ] as const) {
      if (value[key] !== undefined && value.subscriptionProviderId !== 'openai-codex') {
        ctx.addIssue({
          code: 'custom',
          message: `${key} is only valid for openai-codex subscriptions.`,
          path: [key],
        });
      }
    }
  });

export type SubscriptionAccountConfigV1 = z.infer<typeof SubscriptionAccountConfigV1Schema>;

// ---------------------------------------------------------------------------
// 7. local-ai/<backend> (v1, authority-bearing closed core with consent provenance)
// ---------------------------------------------------------------------------

/** Standing configuration for one supervised local AI backend (`local-ai/<backend>`). */
export const LocalAiBackendConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    backendId: LocalBackendIdSchema,
    enabled: z.boolean(),
    selectedModelId: z.string().min(1),
    threads: z.number().int().min(1).max(8),
    licenseAcceptance: z
      .object({
        acceptedAt: z.string().min(1),
        acceptedByUserId: UserIdSchema.optional(),
        modelId: z.string().min(1),
        termsDigest: ResourceDigestSchema.optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.licenseAcceptance.modelId !== value.selectedModelId) {
      ctx.addIssue({
        code: 'custom',
        message: 'License acceptance modelId must match selectedModelId.',
        path: ['licenseAcceptance', 'modelId'],
      });
    }
  });

export type LocalAiBackendConfigV1 = z.infer<typeof LocalAiBackendConfigV1Schema>;

// ---------------------------------------------------------------------------
// 8. agent/<id> (v2, authority-bearing closed core, fixed Worker shim, no open bags)
// ---------------------------------------------------------------------------

const BUILD_ARGUMENT_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const StrictAgentImageReferenceSchema = z
  .object({
    kind: z.literal('reference'),
    pullPolicy: z.enum(['always', 'if-not-present', 'never']),
    ref: z.string().min(1),
  })
  .strict();

const StrictAgentImageBuildSchema = z
  .object({
    kind: z.literal('build'),
    arguments: z.record(z.string().regex(BUILD_ARGUMENT_NAME_PATTERN), z.string()).default({}),
    contextDigest: z.literal(EMPTY_BUILD_CONTEXT_DIGEST),
    contextRef: z.literal(EMPTY_BUILD_CONTEXT_REF),
    egress: AgentEnvironmentBuildEgressSchema,
    input: AgentEnvironmentDockerfileInputSchema,
    layerLimit: z.number().int().min(1).max(128),
    outputLimitBytes: z.number().int().min(1).max(21_474_836_480),
    timeLimitSeconds: z.number().int().min(1).max(1800),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [name, argument] of Object.entries(value.arguments)) {
      if (
        SECRET_SHAPED_BUILD_ARGUMENT_PATTERN.test(name) ||
        SECRET_SHAPED_BUILD_ARGUMENT_PATTERN.test(argument)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: 'Build arguments must not contain secret-shaped names or values.',
          path: ['arguments', name],
        });
      }
    }
  });

/** Fixed Worker shim executable; authored Agent configs cannot supply runtime.command (R1 #6). */
export const FIXED_WORKER_SHIM_ARGV = ['openkit-worker-shim'] as const;

const StrictAgentRuntimeSchema = z
  .object({
    command: z.never().optional(),
    adapter: z.string().min(1),
    environment: AuthoredNativeEnvironmentSchema.optional(),
    binaries: z.array(AgentEnvironmentBinarySchema).min(1),
    image: z.discriminatedUnion('kind', [
      StrictAgentImageReferenceSchema,
      StrictAgentImageBuildSchema,
    ]),
    kind: z.string().min(1),
    version: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((runtime, ctx) => {
    for (const name of Object.keys(runtime.environment ?? {})) {
      if (isProtectedNativeEnvironmentName(name, runtime.adapter)) {
        ctx.addIssue({
          code: 'custom',
          path: ['environment', name],
          message: 'Native environment name is managed.',
        });
      }
    }
  });

const StrictAgentModelsSchema = z
  .object({
    preferredLogicalModelId: z.string().min(1),
    reasoningEffort: ReasoningEffortSchema.optional(),
    allowedLogicalModelIds: z.union([
      z.literal('all'),
      z
        .array(z.string().min(1))
        .min(1)
        .refine((ids) => new Set(ids).size === ids.length, {
          message: 'Allowed logical model ids must be unique.',
        }),
    ]),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.allowedLogicalModelIds !== 'all' &&
      !value.allowedLogicalModelIds.includes(value.preferredLogicalModelId)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'The preferred logical model must be included in the allowed model list.',
        path: ['preferredLogicalModelId'],
      });
    }
  });

const StrictAgentProfileSchema = z
  .object({
    id: z.string().min(1),
    instructionsRef: z.string().min(1).optional(),
    preferredLogicalModelId: z.string().min(1).optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    allowedLogicalModelIds: z
      .union([z.literal('all'), z.array(z.string().min(1)).min(1)])
      .optional(),
    skills: z.array(AuthoredAgentSkillEntrySchema).default([]),
    mcp: z.array(AuthoredAgentMcpEntrySchema).default([]),
  })
  .strict();

const StrictAgentWorkspaceInputSchema = z
  .object({
    access: z.enum(['read-only', 'read-write']).optional(),
    id: z.string().min(1).optional(),
    sourceRef: z.string().min(1).optional(),
    target: z.string().min(1).optional(),
  })
  .strict();

const StrictAgentFilesystemSchema = z
  .object({
    mount: z.string().min(1),
  })
  .strict();

const StrictAgentWorkspaceSchema = z
  .object({
    env: z.record(z.string().min(1), z.string()).optional(),
    ephemeralEnv: z.record(z.string().min(1), z.string()).optional(),
    filesystems: z.array(StrictAgentFilesystemSchema).optional(),
    inputs: z.array(StrictAgentWorkspaceInputSchema).optional(),
    root: z.string().min(1).optional(),
  })
  .strict();

const StrictAgentBackendRequirementsSchema = z
  .object({
    allowedKinds: z.array(WorkerGovernanceBackendKindSchema).min(1).optional(),
    preferred: WorkerGovernanceBackendKindSchema.optional(),
    requiredCapabilities: z.array(WorkerGovernanceBackendCapabilitySchema).default([]),
  })
  .strict();

const StrictAgentCredentialDeclarationSchema = z
  .union([AgentEnvironmentCredentialDeclarationSchema, AgentEnvironmentCredentialRequirementSchema])
  .superRefine((value, ctx) => {
    if (value.visibility === 'runtime-token' && 'vaultGrantId' in value) {
      ctx.addIssue({
        code: 'custom',
        message: 'Codex Login requirements must use an explicit Workspace credential binding.',
        path: ['vaultGrantId'],
      });
    }
    if ('vaultGrantId' in value && value.requirementId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'Direct Server credential declarations must not declare requirementId.',
        path: ['requirementId'],
      });
    }
  });

const StrictAgentSandboxSchema = z
  .object({
    backend: StrictAgentBackendRequirementsSchema.optional(),
    credentialDeclarations: z.array(StrictAgentCredentialDeclarationSchema).default([]),
    filesystem: WorkerSandboxAccessSchema.shape.filesystem,
    network: WorkerSandboxAccessSchema.shape.network,
  })
  .strict();

/**
 * Standing Agent manifest document (`agent/<id>`, schemaVersion 2).
 * Rejects `runtime.command` (fixed `openkit-worker-shim`), arbitrary control maps (`permissions`,
 * `lifecycle`, `resources`, `observability`, `readiness`), and unknown authority keys (R1 #6).
 */
export const AgentConfigV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    id: z.string().min(1),
    displayName: z.string().min(1),
    defaultProfileId: z.string().min(1).optional(),
    models: StrictAgentModelsSchema,
    profiles: z.array(StrictAgentProfileSchema).optional(),
    runtime: StrictAgentRuntimeSchema,
    sandbox: StrictAgentSandboxSchema.optional(),
    skills: z.array(AuthoredAgentSkillEntrySchema).optional(),
    mcp: z.array(AuthoredAgentMcpEntrySchema).optional(),
    workspace: StrictAgentWorkspaceSchema.optional(),
    // Rejected arbitrary control maps (§4.7)
    permissions: z.never().optional(),
    lifecycle: z.never().optional(),
    resources: z.never().optional(),
    observability: z.never().optional(),
    readiness: z.never().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const profileIds = new Set<string>();
    for (const [idx, profile] of (value.profiles ?? []).entries()) {
      if (profileIds.has(profile.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate Agent profile: ${profile.id}.`,
          path: ['profiles', idx, 'id'],
        });
      }
      profileIds.add(profile.id);
    }
    if (value.defaultProfileId !== undefined && !profileIds.has(value.defaultProfileId)) {
      ctx.addIssue({
        code: 'custom',
        message: `defaultProfileId is not declared in profiles: ${value.defaultProfileId}.`,
        path: ['defaultProfileId'],
      });
    }
    const binaryPaths = new Set(value.runtime.binaries.map((b) => b.path));
    for (const [gIdx, grant] of (value.sandbox?.network ?? []).entries()) {
      for (const [bIdx, bin] of (grant.binaries ?? []).entries()) {
        if (!binaryPaths.has(bin)) {
          ctx.addIssue({
            code: 'custom',
            message: `Sandbox network binary is not declared by the runtime: ${bin}`,
            path: ['sandbox', 'network', gIdx, 'binaries', bIdx],
          });
        }
      }
    }
    const credIds = new Set<string>();
    const reqIds = new Set<string>();
    for (const [idx, decl] of (value.sandbox?.credentialDeclarations ?? []).entries()) {
      if (decl.visibility === 'runtime-token' && value.runtime.adapter !== 'codex') {
        ctx.addIssue({
          code: 'custom',
          message: 'The codex-login consumer requires the Codex runtime adapter.',
          path: ['sandbox', 'credentialDeclarations', idx, 'consumer'],
        });
      }
      if (credIds.has(decl.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate credential declaration: ${decl.id}.`,
          path: ['sandbox', 'credentialDeclarations', idx, 'id'],
        });
      }
      credIds.add(decl.id);
      if (decl.requirementId !== undefined) {
        if (reqIds.has(decl.requirementId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate credential requirement: ${decl.requirementId}.`,
            path: ['sandbox', 'credentialDeclarations', idx, 'requirementId'],
          });
        }
        reqIds.add(decl.requirementId);
      }
    }
    for (const field of ['filesystem', 'network'] as const) {
      const ids = new Set<string>();
      for (const [idx, decl] of (value.sandbox?.[field] ?? []).entries()) {
        if (ids.has(decl.id)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate sandbox ${field} declaration: ${decl.id}.`,
            path: ['sandbox', field, idx, 'id'],
          });
        }
        ids.add(decl.id);
      }
    }
  });

export type AgentConfigV2 = z.infer<typeof AgentConfigV2Schema>;

// ---------------------------------------------------------------------------
// 9. internal-roles/default (v1, descriptive extension)
// ---------------------------------------------------------------------------

const StrictInternalRoleLimitsSchema = z
  .object({
    maxModelTurns: z.number().int().positive(),
    maxToolCalls: z.number().int().positive(),
    deadlineMs: z.number().int().positive().max(2_147_483_647),
  })
  .strict();

const StrictInternalRoleProfileBase = {
  id: z.string().min(1),
  preferredLogicalModelId: z.string().min(1).optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  compatibleLogicalModelIds: z.array(z.string().min(1)).default([]),
  requiredLogicalModelCapabilities: z.array(z.string().min(1)).default([]),
};

const StrictInternalRoleProfileSchema = z.union([
  z
    .object({
      ...StrictInternalRoleProfileBase,
      roleId: z.literal('knowledge-manager'),
      limits: StrictInternalRoleLimitsSchema.default({
        maxModelTurns: 16,
        maxToolCalls: 48,
        deadlineMs: KNOWLEDGE_MANAGER_RUN_DEADLINE_MS,
      }),
    })
    .strict(),
  z
    .object({
      ...StrictInternalRoleProfileBase,
      roleId: z.literal('assistant'),
      limits: StrictInternalRoleLimitsSchema.default({
        maxModelTurns: 16,
        maxToolCalls: 48,
        deadlineMs: ASSISTANT_RUN_DEADLINE_MS,
      }),
    })
    .strict(),
  z
    .object({
      ...StrictInternalRoleProfileBase,
      roleId: z
        .string()
        .min(1)
        .regex(/^(?!(?:knowledge-manager|assistant)$)/),
      limits: StrictInternalRoleLimitsSchema.default({
        maxModelTurns: 16,
        maxToolCalls: 48,
        deadlineMs: 120_000,
      }),
    })
    .strict(),
]);

/** Standing internal-roles configuration (`internal-roles/default`). */
export const InternalRolesConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    defaultLogicalModelId: z.string().min(1).optional(),
    profiles: z.array(StrictInternalRoleProfileSchema).default([]),
    extensions: DescriptiveExtensionEnvelopeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = new Set<string>();
    for (const [idx, profile] of value.profiles.entries()) {
      if (ids.has(profile.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate internal-role profile: ${profile.id}.`,
          path: ['profiles', idx, 'id'],
        });
      }
      ids.add(profile.id);
    }
  });

/** Write-admission variant enforcing the 120,000 ms deadline floor. */
export const InternalRolesConfigV1WriteSchema = InternalRolesConfigV1Schema.superRefine(
  (value, ctx) => {
    for (const [idx, profile] of value.profiles.entries()) {
      if (profile.limits.deadlineMs < INTERNAL_ROLE_PROFILE_WRITE_MINIMUM_DEADLINE_MS) {
        ctx.addIssue({
          code: 'custom',
          message: `Internal-role deadlineMs must be at least ${INTERNAL_ROLE_PROFILE_WRITE_MINIMUM_DEADLINE_MS} ms.`,
          path: ['profiles', idx, 'limits', 'deadlineMs'],
        });
      }
    }
  }
);

export type InternalRolesConfigV1 = z.infer<typeof InternalRolesConfigV1Schema>;

// ---------------------------------------------------------------------------
// 10. workspace.settings/default (v2, authority-bearing closed core)
// ---------------------------------------------------------------------------

function isSafeRelativeRootPath(value: string): boolean {
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.includes('\\')) {
    return false;
  }
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '..');
}

const StrictWorkspaceAgentBindingSchema = z
  .object({
    agentId: z.string().min(1),
    profileId: z.string().min(1).optional(),
    preferredLogicalModelId: z.string().min(1).optional(),
    allowedLogicalModelIds: z
      .union([z.literal('all'), z.array(z.string().min(1)).min(1)])
      .optional(),
    credentialBindings: z.array(WorkspaceCredentialBindingSchema).default([]),
    skills: z.array(AuthoredAgentSkillEntrySchema).default([]),
    mcp: z.array(AuthoredAgentMcpEntrySchema).default([]),
    sandbox: StrictAgentSandboxSchema.optional(),
  })
  .strict();

const StrictWorkspaceInternalRoleBindingSchema = z
  .object({
    roleId: z.string().min(1),
    profileId: z.string().min(1).optional(),
    preferredLogicalModelId: z.string().min(1).optional(),
  })
  .strict();

/**
 * Standing Workspace settings document (`workspace.settings/default`, schemaVersion 2).
 * Excludes `name` (`control_workspaces` owns it), `defaultKnowledgeBaseId` (`notebook_heads` owns it),
 * and `policy.mediation` (`policy/default` owns it). Retains `channels: 'off'` refusal switch (R1 #1).
 */
export const WorkspaceSettingsConfigV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    /** Absent for normal Channel eligibility; literal 'off' refuses Channels for this Workspace. */
    channels: z.literal('off').optional(),
    defaultAgentId: z.string().min(1).nullable().optional(),
    workDataCapture: z
      .object({
        value: z.enum(['off', 'on']).optional(),
        tasks: z
          .record(z.string().min(1), z.object({ value: z.enum(['off', 'on']) }).strict())
          .optional(),
      })
      .strict()
      .optional(),
    knowledgeMounts: KnowledgeMountsSchema.optional(),
    knowledgeMaintenance: KnowledgeMaintenanceSchema.optional(),
    agents: z.array(StrictWorkspaceAgentBindingSchema).default([]),
    internalRoles: z.array(StrictWorkspaceInternalRoleBindingSchema).default([]),
    assistant: z
      .object({
        resources: z
          .object({
            skillIds: z.array(z.string().min(1)).refine((ids) => new Set(ids).size === ids.length, {
              message: 'Assistant Skill IDs must be unique.',
            }),
          })
          .strict()
          .optional(),
        repositoryInspection: z
          .object({
            enabled: z.boolean().default(true),
            excludedPaths: z
              .array(
                z
                  .string()
                  .min(1)
                  .refine(
                    isSafeRelativeRootPath,
                    'Repository inspection excluded paths must be relative and stay inside the repository root.'
                  )
              )
              .default([]),
          })
          .strict()
          .default({ enabled: true, excludedPaths: [] }),
      })
      .strict()
      .default({ repositoryInspection: { enabled: true, excludedPaths: [] } }),
    roots: z.array(WorkspaceRootSchema).default([]),
    // Explicitly forbidden migrated fields.
    name: z.never().optional(),
    defaultKnowledgeBaseId: z.never().optional(),
    policy: z.never().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const checkUnique = <T extends Record<K, string>, K extends keyof T>(
      items: readonly T[],
      key: K,
      path: Array<string | number>
    ) => {
      const seen = new Set<string>();
      for (const [idx, item] of items.entries()) {
        if (seen.has(item[key])) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate ${String(key)}: ${item[key]}.`,
            path: [...path, idx, String(key)],
          });
        }
        seen.add(item[key]);
      }
    };
    checkUnique(value.roots, 'id', ['roots']);
    checkUnique(value.agents, 'agentId', ['agents']);
    checkUnique(value.internalRoles, 'roleId', ['internalRoles']);
    for (const [aIdx, agent] of value.agents.entries()) {
      checkUnique(agent.credentialBindings, 'requirementId', [
        'agents',
        aIdx,
        'credentialBindings',
      ]);
      for (const [dIdx, decl] of (agent.sandbox?.credentialDeclarations ?? []).entries()) {
        if ('vaultGrantId' in decl) {
          ctx.addIssue({
            code: 'custom',
            message: 'Workspace Agent extensions must bind reusable credential requirements.',
            path: ['agents', aIdx, 'sandbox', 'credentialDeclarations', dIdx],
          });
        }
      }
    }
  });

export type WorkspaceSettingsConfigV2 = z.infer<typeof WorkspaceSettingsConfigV2Schema>;

// ---------------------------------------------------------------------------
// 11. workspace.data-sources/default (v2, authority-bearing closed core, R1 #6)
// ---------------------------------------------------------------------------

/** Typed per-kind data source locator (no arbitrary authority bags, no embedded credentials). */
export const TypedDataSourceLocatorV2Schema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('git'),
      url: z.string().url(),
      commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
      ref: z.string().min(1).optional(),
    })
    .strict()
    .superRefine((value, ctx) => {
      try {
        requireCredentialFreeHttpsGitLocator({ url: value.url, commit: value.commit });
      } catch (err) {
        ctx.addIssue({
          code: 'custom',
          message: err instanceof Error ? err.message : 'Invalid Git locator.',
          path: ['url'],
        });
      }
    }),
  z.object({ kind: z.literal('workspace-file'), relativePath: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('workspace-dir'), relativePath: z.string().min(1) }).strict(),
  z
    .object({
      kind: z.enum(['s3', 'r2', 'gcs', 'azure-blob', 'box', 's3-files']),
      bucketOrContainer: z.string().min(1),
      prefix: z.string().optional(),
      endpoint: HttpOriginSchema.optional(),
      region: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('http-archive'),
      url: z
        .string()
        .url()
        .refine((v) => {
          const u = new URL(v);
          return u.protocol === 'https:' && !u.username && !u.password;
        }, 'HTTP archive URL must be credential-free HTTPS.'),
      digest: ResourceDigestSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('openkit-artifact'),
      artifactId: z.string().min(1),
      version: z.number().int().positive().optional(),
    })
    .strict(),
]);

/** Supported typed sync options (never an arbitrary authority bag). */
export const DataSourceSyncOptionsV2Schema = z
  .object({
    subpath: z.string().min(1).optional(),
    sparsePaths: z.array(z.string().min(1)).optional(),
    shallow: z.boolean().optional(),
  })
  .strict();

/** Core repository designation lifted out of `extensions` (S2 §4.7). */
export const DataSourceRepositoryDesignationV2Schema = z
  .object({
    role: z.enum(['primary', 'secondary']),
    defaultBranch: z.string().min(1).optional(),
    worktreeMode: z.enum(['public-readonly', 'managed']).default('public-readonly'),
  })
  .strict();

/** Closed-core Workspace data source record (schemaVersion 2; required nonempty displayName, R1 #6). */
export const WorkspaceDataSourceV2Schema = z
  .object({
    id: z
      .string()
      .min(1)
      .regex(/^[A-Za-z0-9._-]+$/),
    kind: WorkspaceDataSourceKindSchema,
    displayName: z.string().trim().min(1),
    locator: TypedDataSourceLocatorV2Schema,
    access: WorkspaceDataSourceAccessSchema,
    sensitivity: WorkspaceDataSourceSensitivitySchema,
    vaultGrantRef: VaultGrantIdSchema.optional(),
    allowedSlotKinds: z.array(WorkspaceSlotKindSchema).min(1),
    status: z.enum(['active', 'disabled']),
    repository: DataSourceRepositoryDesignationV2Schema.optional(),
    syncOptions: DataSourceSyncOptionsV2Schema.optional(),
    requiredFeatures: z.array(z.string().min(1)).default([]),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.locator.kind !== value.kind) {
      ctx.addIssue({
        code: 'custom',
        message: `Locator kind "${value.locator.kind}" must match source kind "${value.kind}".`,
        path: ['locator', 'kind'],
      });
    }
    if (value.repository && value.kind !== 'git') {
      ctx.addIssue({
        code: 'custom',
        message: 'Repository designation is only valid for git data sources.',
        path: ['repository'],
      });
    }
    for (const [idx, feat] of value.requiredFeatures.entries()) {
      if (!isRegisteredRequiredFeature(feat)) {
        ctx.addIssue({
          code: 'custom',
          message: `Unregistered required feature: ${feat}`,
          path: ['requiredFeatures', idx],
        });
      }
    }
  });

/** Standing Workspace data sources document (`workspace.data-sources/default`, schemaVersion 2). */
export const WorkspaceDataSourcesConfigV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    sources: z.array(WorkspaceDataSourceV2Schema).default([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const [idx, source] of value.sources.entries()) {
      if (seen.has(source.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate workspace data source id: ${source.id}.`,
          path: ['sources', idx, 'id'],
        });
      }
      seen.add(source.id);
    }
  });

export type WorkspaceDataSourcesConfigV2 = z.infer<typeof WorkspaceDataSourcesConfigV2Schema>;
export type WorkspaceDataSourceV2 = z.infer<typeof WorkspaceDataSourceV2Schema>;

// ---------------------------------------------------------------------------
// 12. user.preferences/default (v1, descriptive extension, no defaultKnowledgeBaseId)
// ---------------------------------------------------------------------------

const StrictUserInternalRolePreferenceSchema = z
  .object({
    roleId: z.string().min(1),
    profileId: z.string().min(1).optional(),
    logicalModelId: z.string().min(1).optional(),
  })
  .strict();

const StrictUserWorkspacePreferenceSchema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    agentId: z.string().min(1).optional(),
    profileId: z.string().min(1).optional(),
    logicalModelId: z.string().min(1).optional(),
    internalRoles: z.array(StrictUserInternalRolePreferenceSchema).default([]),
  })
  .strict();

/** Standing User preferences document (`user.preferences/default`). */
export const UserPreferencesConfigV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    knowledgeMounts: KnowledgeMountsSchema.optional(),
    knowledgeMaintenance: KnowledgeMaintenanceSchema.optional(),
    workspaces: z.array(StrictUserWorkspacePreferenceSchema).default([]),
    extensions: DescriptiveExtensionEnvelopeSchema.optional(),
    defaultKnowledgeBaseId: z.never().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const wsIds = new Set<string>();
    for (const [idx, ws] of value.workspaces.entries()) {
      if (wsIds.has(ws.workspaceId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate Workspace preference: ${ws.workspaceId}.`,
          path: ['workspaces', idx, 'workspaceId'],
        });
      }
      wsIds.add(ws.workspaceId);
      const roleIds = new Set<string>();
      for (const [rIdx, role] of ws.internalRoles.entries()) {
        if (roleIds.has(role.roleId)) {
          ctx.addIssue({
            code: 'custom',
            message: `Duplicate internal role preference: ${role.roleId}.`,
            path: ['workspaces', idx, 'internalRoles', rIdx, 'roleId'],
          });
        }
        roleIds.add(role.roleId);
      }
    }
  });

export type UserPreferencesConfigV1 = z.infer<typeof UserPreferencesConfigV1Schema>;

// ---------------------------------------------------------------------------
// 13. supply.catalog/default (v2, authority-bearing closed core, R1 #2/#3)
// ---------------------------------------------------------------------------

/** Immutable Skill version metadata in standing catalog exports (excludes operational `contentState`). */
export const SupplySkillVersionV2Schema = z
  .object({
    createdAt: z.string().min(1),
    digest: ResourceDigestSchema,
    digestFormat: z.literal(OPENKIT_TREE_DIGEST_FORMAT),
    entryId: ResourceCatalogIdSchema,
    inventory: z.array(ResourceInventoryEntrySchema),
    producer: CatalogProducerSchema,
    provenance: z
      .object({
        baseDigest: ResourceDigestSchema.nullable().default(null),
        pluginMemberKey: z.string().min(1).nullable().default(null),
        pluginVersionDigest: ResourceDigestSchema.nullable().default(null),
        sourceCommit: z.string().min(1).nullable().default(null),
        sourceLocator: z.string().min(1).max(8192).optional(),
        sourceSubpath: z.string().min(1).nullable().default(null),
        uploadedSourceId: z.string().min(1).nullable().default(null),
      })
      .strict(),
    publisherVersion: z.string().min(1).nullable().default(null),
  })
  .strict();

/** Standing Supply catalog document (`supply.catalog/default`, schemaVersion 2). */
export const SupplyCatalogConfigV2Schema = z
  .object({
    schemaVersion: z.literal(2),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    scope: z.enum(['server', 'workspace']),
    skills: z
      .object({
        entries: z.array(SkillEntryRecordSchema).default([]),
        versions: z.array(SupplySkillVersionV2Schema).default([]),
        pins: z.array(SkillPinRecordSchema).default([]),
      })
      .strict()
      .default({ entries: [], versions: [], pins: [] }),
    mcp: z
      .object({
        entries: z.array(McpEntryRecordSchema).default([]),
        versions: z.array(McpConfigVersionRecordSchema).default([]),
        bindings: z.array(McpBindingRecordSchema).default([]),
        disabledServerIds: z.array(ResourceCatalogIdSchema).default([]),
      })
      .strict()
      .default({ entries: [], versions: [], bindings: [], disabledServerIds: [] }),
    plugins: z
      .object({
        entries: z.array(PluginEntryRecordSchema).default([]),
        versions: z.array(PluginVersionRecordSchema).default([]),
        installations: z.array(PluginInstallationRecordSchema).default([]),
      })
      .strict()
      .default({ entries: [], versions: [], installations: [] }),
    connectors: z
      .object({
        entries: z.array(ConnectorEntrySchema).default([]),
        versions: z.array(ConnectorVersionSchema).default([]),
      })
      .strict()
      .default({ entries: [], versions: [] }),
    lightApps: z
      .object({
        entries: z.array(LightAppDefinitionEntryRecordSchema).default([]),
        versions: z.array(LightAppDefinitionVersionRecordSchema).default([]),
        pins: z.array(LightAppDefinitionPinRecordSchema).default([]),
      })
      .strict()
      .default({ entries: [], versions: [], pins: [] }),
    // Operational fields explicitly excluded from standing revisions (R1 #3).
    publicationAuditRefs: z.never().optional(),
  })
  .strict()
  .superRefine((doc, ctx) => {
    // Every selected digest must reference a matching version of the SAME entry.
    const skillVersionsByEntry = new Map<string, Set<string>>();
    for (const v of doc.skills.versions) {
      let set = skillVersionsByEntry.get(v.entryId);
      if (!set) {
        set = new Set();
        skillVersionsByEntry.set(v.entryId, set);
      }
      set.add(v.digest);
    }
    for (const [idx, entry] of doc.skills.entries.entries()) {
      if (entry.availability === 'removed' && entry.currentDigest !== null) {
        ctx.addIssue({
          code: 'custom',
          message: `Removed skill entry "${entry.id}" must have null currentDigest.`,
          path: ['skills', 'entries', idx, 'currentDigest'],
        });
      }
      if (
        entry.currentDigest !== null &&
        !skillVersionsByEntry.get(entry.id)?.has(entry.currentDigest)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `Skill entry "${entry.id}" selects unknown version digest "${entry.currentDigest}".`,
          path: ['skills', 'entries', idx, 'currentDigest'],
        });
      }
    }
    const mcpVersionsByEntry = new Map<string, Set<string>>();
    for (const v of doc.mcp.versions) {
      let set = mcpVersionsByEntry.get(v.entryId);
      if (!set) {
        set = new Set();
        mcpVersionsByEntry.set(v.entryId, set);
      }
      set.add(v.digest);
    }
    for (const [idx, entry] of doc.mcp.entries.entries()) {
      if (entry.availability === 'removed' && entry.currentVersionDigest !== null) {
        ctx.addIssue({
          code: 'custom',
          message: `Removed MCP entry "${entry.id}" must have null currentVersionDigest.`,
          path: ['mcp', 'entries', idx, 'currentVersionDigest'],
        });
      }
      if (
        entry.currentVersionDigest !== null &&
        !mcpVersionsByEntry.get(entry.id)?.has(entry.currentVersionDigest)
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `MCP entry "${entry.id}" selects unknown version digest "${entry.currentVersionDigest}".`,
          path: ['mcp', 'entries', idx, 'currentVersionDigest'],
        });
      }
    }
  });

export type SupplyCatalogConfigV2 = z.infer<typeof SupplyCatalogConfigV2Schema>;

// Re-export Policy schemas for unified kind dispatch.
export {
  AuditEventIdSchema,
  PolicyDocumentV1Schema,
  WORKSPACE_RESOURCE_POLICY_FEATURE,
  WorkspacePolicyDocumentSchema,
};
