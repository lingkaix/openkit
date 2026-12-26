import { z } from 'zod';
import { StaticProviderAccessShapeSchema } from './provider-access-shapes.js';
import { authoredConfigRequiredFeaturesSchema } from './schema-evolution.js';

/** Required feature id that gates layered Gateway chat routing and per-layer strategies. */
export const GATEWAY_ROUTING_FEATURE = 'gateway.routing.v1' as const;

/**
 * Maximum expanded concrete entries permitted for one Logical Model that references at least one
 * other Logical Model. Direct-only Logical Models stay unbounded so migrated flat files remain valid.
 */
export const GATEWAY_MAX_NESTED_PLAN_ENTRIES = 256;

/** Closed set of Logical Model IDs that may declare `routes: "shipped"`. */
export const GATEWAY_SHIPPED_TIER_IDS = ['pro', 'core', 'flash', 'lite'] as const;

/** One shipped tier Logical Model ID. */
export type GatewayShippedTierId = (typeof GATEWAY_SHIPPED_TIER_IDS)[number];

/** Returns true when a Logical Model ID belongs to the closed shipped tier set. */
export function isGatewayShippedTierId(id: string): id is GatewayShippedTierId {
  return (GATEWAY_SHIPPED_TIER_IDS as readonly string[]).includes(id);
}

/** Closed set of supported Gateway chat routing strategies. */
export const GATEWAY_ROUTING_STRATEGIES = ['order', 'manual', 'rotate', 'smart'] as const;

/** One supported Gateway chat routing strategy. */
export type GatewayRoutingStrategy = (typeof GATEWAY_ROUTING_STRATEGIES)[number];

/** Closed core enum for Gateway chat routing strategies. */
export const GatewayRoutingStrategySchema = z.enum(GATEWAY_ROUTING_STRATEGIES);

/** One concrete private Provider route member behind a worker-visible logical model or speech chain. */
export const GatewayConcreteRouteMemberSchema = z
  .object({
    id: z.string().min(1),
    providerProfileId: z.string().min(1),
    providerModel: z.string().min(1),
    logicalModelId: z.never().optional(),
  })
  .strip();

/** One nested logical route member referencing another declared Logical Model. */
export const GatewayLogicalRouteMemberSchema = z
  .object({
    id: z.string().min(1),
    logicalModelId: z.string().min(1),
    providerProfileId: z.never().optional(),
    providerModel: z.never().optional(),
  })
  .strip();

/** One concrete or nested logical route member inside a chat Logical Model. */
export const GatewayRouteMemberSchema = z.union([
  GatewayConcreteRouteMemberSchema,
  GatewayLogicalRouteMemberSchema,
]);

/** One concrete Provider route member. */
export type GatewayConcreteRouteMember = {
  id: string;
  providerProfileId: string;
  providerModel: string;
};

/** One nested Logical Model route member. */
export type GatewayLogicalRouteMember = {
  id: string;
  logicalModelId: string;
};

/** One chat Logical Model route member (concrete target or nested Logical Model reference). */
export type GatewayRouteMember = GatewayConcreteRouteMember | GatewayLogicalRouteMember;

/** Type guard distinguishing a nested Logical Model route member from a concrete Provider target. */
export function isGatewayLogicalRouteMember(
  member: GatewayRouteMember
): member is GatewayLogicalRouteMember {
  return typeof (member as { logicalModelId?: unknown }).logicalModelId === 'string';
}

/** Type guard distinguishing a concrete Provider route member from a nested Logical Model reference. */
export function isGatewayConcreteRouteMember(
  member: GatewayRouteMember
): member is GatewayConcreteRouteMember {
  return typeof (member as { providerProfileId?: unknown }).providerProfileId === 'string';
}

/** OpenKit-owned context policy for one logical model. */
export const GatewayContextManagementSchema = z
  .object({
    type: z.literal('compaction'),
    compactThreshold: z.number().int().positive(),
  })
  .strip();

/** Optional chat routing controls; unknown additive descriptive keys are stripped and warned. */
export const GatewayChatRoutingSchema = z
  .object({
    strategy: GatewayRoutingStrategySchema.optional(),
    pick: z.string().min(1).optional(),
    // Residual legacy failover switch is explicitly rejected in gateway.routing.v1.
    autoFailover: z.never().optional(),
  })
  .strip();

/** Authored chat routing controls. */
export type GatewayChatRouting = {
  strategy?: GatewayRoutingStrategy | undefined;
  pick?: string | undefined;
};

/** Optional transcription routing controls; unknown additive keys are ignored by the reader. */
export const GatewayTranscriptionRoutingSchema = z
  .object({
    autoFailover: z.boolean(),
  })
  .strip();

/** One logical chat model and its ordered private route members (may be empty or `"shipped"`). */
export const GatewayLogicalModelSchema = z
  .object({
    id: z.string().min(1),
    displayName: z.string().trim().min(1),
    routing: GatewayChatRoutingSchema.optional(),
    contextManagement: z.array(GatewayContextManagementSchema).length(1),
    routes: z.union([z.literal('shipped'), z.array(GatewayRouteMemberSchema)]),
  })
  .strip()
  .superRefine((value, ctx) => {
    if (value.routes === 'shipped') {
      if (!isGatewayShippedTierId(value.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Shipped routes are only permitted for shipped tiers (${GATEWAY_SHIPPED_TIER_IDS.join(', ')}), not "${value.id}".`,
          path: ['routes'],
        });
      }
      if (value.routing?.pick !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message:
            'routing.pick requires an explicit routes array and cannot be used with routes: "shipped".',
          path: ['routing', 'pick'],
        });
      }
      return;
    }
    addDuplicateIdIssues(value.routes, ctx, ['routes']);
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

/** Ordered speech route. A stored single member is read as a one-element chain. */
export const GatewayTranscriptionSchema = z
  .object({
    routing: GatewayTranscriptionRoutingSchema.optional(),
    routes: z.array(GatewayConcreteRouteMemberSchema).min(1),
  })
  .strip()
  .superRefine((value, ctx) => addDuplicateIdIssues(value.routes, ctx, ['routes']));

/** Authored transcription chain. */
export type GatewayTranscription = z.infer<typeof GatewayTranscriptionSchema>;

/** Reads the historical single-member transcription value as a one-element chain. */
function normalizeTranscription(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  if (!Object.hasOwn(value, 'routes') && Object.hasOwn(value, 'providerProfileId')) {
    return { routes: [value] };
  }
  return value;
}

const GatewayRequiredFeaturesSchema = authoredConfigRequiredFeaturesSchema([
  GATEWAY_ROUTING_FEATURE,
]).superRefine((features, ctx) => {
  if (!features.includes(GATEWAY_ROUTING_FEATURE)) {
    ctx.addIssue({
      code: 'custom',
      message: `Gateway configuration requires requiredFeatures to include "${GATEWAY_ROUTING_FEATURE}".`,
      path: [],
    });
  }
});

/** Server-scoped Gateway reader for gateway.routing.v1; descriptive additions are discarded. */
export const GatewayConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    enabled: z.boolean().default(true),
    defaultLogicalModelId: z.string().min(1).optional(),
    /** Logical model that names fresh thread titles. Absent means no title call. */
    titleLogicalModelId: z.string().min(1).optional(),
    logicalModels: z.array(GatewayLogicalModelSchema).default([]),
    /** Explicit static Provider intent; absence never authorizes a credential attachment. */
    providerAccessShapes: z.array(StaticProviderAccessShapeSchema).optional(),
    /** Ordered speech route. It is not a logical chat model. */
    transcription: z.preprocess(normalizeTranscription, GatewayTranscriptionSchema.optional()),
    requiredFeatures: GatewayRequiredFeaturesSchema,
    extensions: z.record(z.string().min(1), z.unknown()).optional(),
  })
  .strip()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.logicalModels, ctx, ['logicalModels']);
    if (value.providerAccessShapes)
      addDuplicateIdIssues(value.providerAccessShapes, ctx, ['providerAccessShapes']);
    addDefaultBindingIssues(value, ctx);
    addLogicalRouteGraphIssues(value.logicalModels, ctx);
  });

/** Authored Gateway configuration. */
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;

/** Authored logical model. */
export type GatewayLogicalModel = z.infer<typeof GatewayLogicalModelSchema>;

/** Pre-gateway.routing.v1 route member schema retained strictly for the accepted one-way startup migration. */
const GatewayLegacyConcreteRouteMemberSchema = z
  .object({
    id: z.string().min(1),
    providerProfileId: z.string().min(1),
    providerModel: z.string().min(1),
  })
  .strip();

/** Pre-gateway.routing.v1 logical model schema retained strictly for the accepted one-way startup migration. */
const GatewayLegacyLogicalModelSchema = z
  .object({
    id: z.string().min(1),
    displayName: z.string().trim().min(1),
    routing: GatewayTranscriptionRoutingSchema.optional(),
    contextManagement: z.array(GatewayContextManagementSchema).length(1),
    routes: z.array(GatewayLegacyConcreteRouteMemberSchema).min(1),
  })
  .strip()
  .superRefine((value, ctx) => addDuplicateIdIssues(value.routes, ctx, ['routes']));

/** Pre-gateway.routing.v1 Gateway config schema used solely by the one-way startup migrator. */
export const GatewayConfigLegacySchema = z
  .object({
    schemaVersion: z.literal(1),
    enabled: z.boolean().default(true),
    defaultLogicalModelId: z.string().min(1).optional(),
    titleLogicalModelId: z.string().min(1).optional(),
    logicalModels: z.array(GatewayLegacyLogicalModelSchema).default([]),
    providerAccessShapes: z.array(StaticProviderAccessShapeSchema).optional(),
    transcription: z.preprocess(normalizeTranscription, GatewayTranscriptionSchema.optional()),
    requiredFeatures: authoredConfigRequiredFeaturesSchema([]).default([]),
    extensions: z.record(z.string().min(1), z.unknown()).optional(),
  })
  .strip()
  .superRefine((value, ctx) => {
    addDuplicateIdIssues(value.logicalModels, ctx, ['logicalModels']);
    if (value.providerAccessShapes)
      addDuplicateIdIssues(value.providerAccessShapes, ctx, ['providerAccessShapes']);
    addDefaultBindingIssues(value, ctx);
  });

/** Pre-gateway.routing.v1 authored Gateway configuration. */
export type GatewayConfigLegacy = z.infer<typeof GatewayConfigLegacySchema>;

function addDefaultBindingIssues(
  value: {
    defaultLogicalModelId?: string | undefined;
    titleLogicalModelId?: string | undefined;
    logicalModels: readonly { id: string }[];
  },
  ctx: z.RefinementCtx
): void {
  if (
    value.defaultLogicalModelId &&
    !value.logicalModels.some((model) => model.id === value.defaultLogicalModelId)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: `Default logical model is not declared: ${value.defaultLogicalModelId}.`,
      path: ['defaultLogicalModelId'],
    });
  }
  if (
    value.titleLogicalModelId &&
    !value.logicalModels.some((model) => model.id === value.titleLogicalModelId)
  ) {
    ctx.addIssue({
      code: 'custom',
      message: `Title logical model is not declared: ${value.titleLogicalModelId}.`,
      path: ['titleLogicalModelId'],
    });
  }
}

function addLogicalRouteGraphIssues(
  logicalModels: readonly GatewayLogicalModel[],
  ctx: z.RefinementCtx
): void {
  const byId = new Map<string, { index: number; model: GatewayLogicalModel }>();
  for (const [index, model] of logicalModels.entries()) {
    if (!byId.has(model.id)) byId.set(model.id, { index, model });
  }

  for (const [modelIndex, model] of logicalModels.entries()) {
    if (!Array.isArray(model.routes)) continue;
    for (const [routeIndex, member] of model.routes.entries()) {
      if (!isGatewayLogicalRouteMember(member)) continue;
      if (!byId.has(member.logicalModelId)) {
        ctx.addIssue({
          code: 'custom',
          message: `Referenced logical model is not declared: ${member.logicalModelId}.`,
          path: ['logicalModels', modelIndex, 'routes', routeIndex, 'logicalModelId'],
        });
      }
    }
  }

  // 0 = unvisited, 1 = visiting (on active stack), 2 = visited (acyclic).
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    const entry = byId.get(id);
    if (!entry) return;
    if (!Array.isArray(entry.model.routes)) {
      state.set(id, 2);
      return;
    }
    state.set(id, 1);
    for (const [routeIndex, member] of entry.model.routes.entries()) {
      if (!isGatewayLogicalRouteMember(member)) continue;
      const targetId = member.logicalModelId;
      if (!byId.has(targetId)) continue;
      const targetState = state.get(targetId) ?? 0;
      if (targetState === 1) {
        ctx.addIssue({
          code: 'custom',
          message: `Cyclic logical model reference: ${id} -> ${targetId}.`,
          path: ['logicalModels', entry.index, 'routes', routeIndex, 'logicalModelId'],
        });
      } else if (targetState === 0) {
        visit(targetId);
      }
    }
    state.set(id, 2);
  };

  for (const model of logicalModels) {
    if ((state.get(model.id) ?? 0) === 0) visit(model.id);
  }

  // Count expanded plan entries via memoized DP without expanding the tree, stopping above the limit.
  const limit = GATEWAY_MAX_NESTED_PLAN_ENTRIES;
  const overLimit = limit + 1;
  const expandedCounts = new Map<string, number>();

  const countPlanEntries = (id: string, active: Set<string>): number | null => {
    const cached = expandedCounts.get(id);
    if (cached !== undefined) return cached;
    if (active.has(id)) return null; // Cycle already reported above; keep cycle message distinct.
    const entry = byId.get(id);
    if (!entry) return 0;
    if (!Array.isArray(entry.model.routes)) {
      expandedCounts.set(id, 1);
      return 1;
    }
    active.add(id);
    let total = 0;
    for (const member of entry.model.routes) {
      if (isGatewayLogicalRouteMember(member)) {
        if (!byId.has(member.logicalModelId)) continue;
        const childCount = countPlanEntries(member.logicalModelId, active);
        if (childCount === null) {
          active.delete(id);
          return null;
        }
        // Count empty referenced models as 1 so doubling chains ending in routes: [] stay bounded.
        total = Math.min(overLimit, total + Math.max(1, childCount));
      } else {
        total = Math.min(overLimit, total + 1);
      }
      if (total >= overLimit) break;
    }
    active.delete(id);
    expandedCounts.set(id, total);
    return total;
  };

  for (const [modelIndex, model] of logicalModels.entries()) {
    if (!Array.isArray(model.routes) || !model.routes.some(isGatewayLogicalRouteMember)) continue;
    const count = countPlanEntries(model.id, new Set<string>());
    if (count !== null && count > limit) {
      ctx.addIssue({
        code: 'custom',
        message: `Logical model "${model.id}" expands to more than ${limit} route entries across nested logical models.`,
        path: ['logicalModels', modelIndex, 'routes'],
      });
    }
  }
}

function addDuplicateIdIssues(
  values: readonly { id: string }[],
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  const ids = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (ids.has(value.id)) {
      ctx.addIssue({
        code: 'custom',
        message: `Duplicate id: ${value.id}.`,
        path: [...path, index, 'id'],
      });
    }
    ids.add(value.id);
  }
}
