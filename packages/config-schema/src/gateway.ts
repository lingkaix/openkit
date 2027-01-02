import { z } from 'zod';

/** Required feature id that gates layered Gateway chat routing and per-layer strategies. */
export const GATEWAY_ROUTING_FEATURE = 'gateway.routing.v1' as const;

/**
 * Maximum expanded concrete entries permitted for one Logical Model that references at least one
 * other Logical Model. Direct-only Logical Models stay unbounded.
 */
export const GATEWAY_MAX_NESTED_PLAN_ENTRIES = 256;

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
