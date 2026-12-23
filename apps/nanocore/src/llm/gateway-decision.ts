import {
  PolicyDigestV1Schema,
  PolicyPrincipalV1Schema,
  PolicyResourceV1Schema,
  UserIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';

/** Maximum exact effect or new definition bytes; never a clipping target. */
export const GATEWAY_DECISION_TEXT_BYTES = 8192;
/** Operational bound for the whole closed action, including JSON escaping and identifiers. */
export const GATEWAY_DECISION_ACTION_BYTES = 128 * 1024;
const boundedText = z
  .string()
  .refine(
    (text) => Buffer.byteLength(text, 'utf8') <= GATEWAY_DECISION_TEXT_BYTES,
    'Decision text exceeds its byte limit.'
  );

/** Core-resolved E9 disclosure only. Payload and definition text remain untrusted data. */
export const GatewayDecisionActionSchema = z
  .object({
    principal: PolicyPrincipalV1Schema,
    onBehalfOf: UserIdSchema.nullable(),
    operation: z.string().min(1),
    target: PolicyResourceV1Schema,
    destinationAudience: z.array(z.string().min(1)).nullable(),
    influenceSources: z.array(z.string().min(1)),
    payload: boundedText.optional(),
    definitionChange: z
      .object({
        oldDigest: PolicyDigestV1Schema.nullable(),
        newDigest: PolicyDigestV1Schema,
        newText: boundedText,
      })
      .strict()
      .optional(),
    vaultReferences: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine(
    (action) => Buffer.byteLength(JSON.stringify(action), 'utf8') <= GATEWAY_DECISION_ACTION_BYTES,
    'Decision action exceeds its envelope limit.'
  );

/** The existing Protocol principal and resource representations constrain this input. */
export type GatewayDecisionAction = z.infer<typeof GatewayDecisionActionSchema>;
/** Mode fixed before the invocation; failure never selects the other mode. */
export type GatewayDecisionMode = 'native' | 'bridged';
/** Closed model reasons versioned with the evaluated binding. */
export type GatewayDecisionReason = 'no_objection' | 'policy_risk' | 'insufficient_evidence';
/** Fixed adapter causes, never Provider messages or rationales. */
export type GatewayDecisionFailureCode =
  | 'invalid_input'
  | 'unsupported'
  | 'unavailable'
  | 'refusal'
  | 'incomplete'
  | 'invalid_output'
  | 'timeout'
  | 'cancelled'
  | 'usage_unavailable';
/** Distinct evidence prevents native confidence from substituting for allow probability. */
export type GatewayDecisionMetric =
  | {
      readonly kind: 'native_probability';
      readonly allowProbability: number;
      readonly confidence: number;
    }
  | { readonly kind: 'bridge_confidence'; readonly confidence: number }
  | { readonly kind: 'failure'; readonly code: GatewayDecisionFailureCode };
/** Private member correlation, not a public or Worker model category. */
export interface GatewayDecisionRoute {
  readonly logicalModelId: string;
  readonly routeId: string;
  readonly mode: GatewayDecisionMode;
}
/** Native usage IDs link the transient result to the already admitted auxiliary call. */
export interface GatewayDecisionResult {
  readonly decision: 'allow' | 'block' | 'escalate';
  readonly reasonCode: GatewayDecisionReason | 'review_failed';
  readonly metric: GatewayDecisionMetric;
  readonly usageRecordIds: readonly string[];
  readonly capabilityCallId: string;
  readonly route: GatewayDecisionRoute;
}
