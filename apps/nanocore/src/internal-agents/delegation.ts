import {
  ArtifactIdSchema,
  ItemIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { WORKER_REPORTING_GUIDANCE } from './agent-reporting.js';

import {
  TaskExpectedArtifactSchema,
  TaskResourceSchema,
  TaskReviewPolicySchema,
  TaskVerificationCheckSchema,
} from './task-shapes.js';

export const STRUCTURED_WORKER_DELEGATION_REQUEST_SCHEMA_VERSION = 1;
export const STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS = 240_000;

const ContextRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace'), id: WorkspaceIdSchema }).strict(),
  z.object({ kind: z.literal('thread'), id: ThreadIdSchema }).strict(),
  z
    .object({
      kind: z.literal('artifact'),
      id: ArtifactIdSchema,
      artifactVersion: z.number().int().positive().optional(),
    })
    .strict(),
  z.object({ kind: z.literal('knowledge'), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('item'), id: ItemIdSchema }).strict(),
]);
const StructuredWorkerDelegationConstraintsSchema = z
  .object({
    maxContextTokens: z
      .number()
      .int()
      .positive()
      .max(STRUCTURED_WORKER_DELEGATION_MAX_CONTEXT_TOKENS),
    maxWorkerIterations: z.literal(1),
  })
  .strict();
const StructuredWorkerDelegationReviewEvidenceSchema = z
  .object({
    itemIds: z.array(ItemIdSchema).max(100),
    artifactIds: z.array(ArtifactIdSchema).max(100),
  })
  .strict();
const StructuredWorkerDelegationReviewContextSchema = z.discriminatedUnion('verdict', [
  z
    .object({
      reviewId: z.string().min(1),
      verdict: z.literal('refine'),
      reason: z.string().min(1).nullable(),
      revisionInstruction: z.string().min(1),
      priorTurnId: TurnIdSchema,
      evidence: StructuredWorkerDelegationReviewEvidenceSchema,
    })
    .strict(),
  z
    .object({
      reviewId: z.string().min(1),
      verdict: z.literal('retry'),
      reason: z.string().min(1),
      revisionInstruction: z.null(),
      priorTurnId: TurnIdSchema,
      evidence: StructuredWorkerDelegationReviewEvidenceSchema,
    })
    .strict(),
]);

/**
 * Source selector used by delegation preparation; only Artifact references may pin an immutable version.
 */
export type DelegationContextRef = z.infer<typeof ContextRefSchema>;

/**
 * Structured worker delegation request for bounded worker execution.
 */
export const StructuredWorkerDelegationRequestSchema = z
  .object({
    schemaVersion: z.literal(STRUCTURED_WORKER_DELEGATION_REQUEST_SCHEMA_VERSION),
    objective: z.string().min(1).max(2_000),
    reporting: z
      .object({ version: z.string().min(1).max(64), text: z.string().min(1).max(4096) })
      .strict()
      .optional(),
    acceptanceCriteria: z.array(z.string().min(1).max(1_000)).min(1).max(20),
    contextRefs: z.array(ContextRefSchema).min(1).max(50),
    resources: z.array(TaskResourceSchema).max(50),
    expectedArtifacts: z.array(TaskExpectedArtifactSchema).max(20),
    constraints: StructuredWorkerDelegationConstraintsSchema,
    verification: z.array(TaskVerificationCheckSchema).min(1).max(20),
    reviewPolicy: TaskReviewPolicySchema,
    escalationConditions: z.array(z.string().min(1).max(1_000)).max(20),
    reviewContext: StructuredWorkerDelegationReviewContextSchema.nullable(),
  })
  .strict();

/**
 * App-local structured worker delegation request.
 */
export type StructuredWorkerDelegationRequest = z.infer<
  typeof StructuredWorkerDelegationRequestSchema
>;

/**
 * Input used to create a structured worker delegation request.
 */
export interface StructuredWorkerDelegationRequestInput {
  /** Concise worker objective. */
  readonly objective: string;
  /** Measurable acceptance criteria for the worker task. */
  readonly acceptanceCriteria: readonly string[];
  /** Source context references selected for the worker. */
  readonly contextRefs: readonly DelegationContextRef[];
  /** Exact semantic resources selected for the worker task. */
  readonly resources: readonly z.input<typeof TaskResourceSchema>[];
  /** Expected artifacts or file changes from the worker task. */
  readonly expectedArtifacts: readonly z.input<typeof TaskExpectedArtifactSchema>[];
  /** Execution constraints for the bounded worker task. */
  readonly constraints: z.input<typeof StructuredWorkerDelegationConstraintsSchema>;
  /** Verification commands or checks expected after worker execution. */
  readonly verification: readonly z.input<typeof TaskVerificationCheckSchema>[];
  /** Review policy for the worker output. */
  readonly reviewPolicy: z.input<typeof TaskReviewPolicySchema>;
  /** Conditions that require the worker to escalate instead of inventing scope. */
  readonly escalationConditions: readonly string[];
  /** Resolved Goal Review context for a continuation, or null for an initial attempt. */
  readonly reviewContext: z.input<typeof StructuredWorkerDelegationReviewContextSchema> | null;
}

/**
 * Creates a structured worker delegation request for bounded worker execution.
 *
 * @param input Structured worker request input.
 * @returns Parsed app-local worker delegation request.
 * @throws z.ZodError when required fields are missing, malformed, or oversized.
 */
export function createStructuredWorkerDelegationRequest(
  input: StructuredWorkerDelegationRequestInput
): StructuredWorkerDelegationRequest {
  return StructuredWorkerDelegationRequestSchema.parse({
    schemaVersion: STRUCTURED_WORKER_DELEGATION_REQUEST_SCHEMA_VERSION,
    objective: input.objective,
    reporting: WORKER_REPORTING_GUIDANCE,
    acceptanceCriteria: input.acceptanceCriteria,
    contextRefs: input.contextRefs,
    resources: input.resources,
    expectedArtifacts: input.expectedArtifacts,
    constraints: input.constraints,
    verification: input.verification,
    reviewPolicy: input.reviewPolicy,
    escalationConditions: input.escalationConditions,
    reviewContext: input.reviewContext,
  });
}

/**
 * Serializes one validated worker request for the existing text Turn boundary.
 *
 * @param request Structured worker request selected for delivery.
 * @returns Compact canonical JSON accepted by text-only worker adapters.
 * @throws z.ZodError when the request does not satisfy the structured contract.
 */
export function serializeStructuredWorkerDelegationRequest(
  request: StructuredWorkerDelegationRequest
): string {
  return JSON.stringify(StructuredWorkerDelegationRequestSchema.parse(request));
}

/** What a message asks a Worker for: the objective of a structured request, or its own words. */
export function objectiveOf(text: string): string {
  if (!text.startsWith('{')) return text;
  try {
    return StructuredWorkerDelegationRequestSchema.parse(JSON.parse(text)).objective;
  } catch {
    // A person can also write text that begins like this.
    return text;
  }
}
