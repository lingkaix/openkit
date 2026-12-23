import { z } from 'zod';
import {
  AccessTokenIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import {
  PendingRequestClaimSchema,
  PendingRequestDispositionSchema,
  PendingRequestResolutionSchema,
  PendingRequestStateSchema,
} from '../requests/pending-request.js';
import { OpenKitAccessTokenScopeSchema } from './access-scope.js';

const goalId = z.string().min(1).max(160);
const goalRevision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const goalText = z.string().trim().min(1).max(16_000);

/** The exact authorizing commitment; these historical revisions are not current-state fences. */
export const GoalCommitmentSchema = z.object({
  intentBasis: z.object({ revision: goalRevision, intent: goalText }),
  cards: z
    .array(
      z.object({
        cardId: goalId,
        revision: goalRevision,
        description: goalText,
        priority: z.number().int(),
      })
    )
    .max(200),
  permittedAdjustments: goalText,
  completionEvidence: z.array(goalText).min(1).max(100),
  boundaries: goalText,
});

/** Exact owner evidence named by a completion candidate. */
export const GoalEvidenceSchema = z.object({
  kind: z.enum(['item', 'artifact', 'capability-call', 'evidence-bundle', 'knowledge-source']),
  id: goalId,
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** Captured accept-completion intent; unresolved work remains explicit. */
export const GoalCompletionCandidateSchema = z.object({
  intentRevision: goalRevision,
  intent: goalText,
  planVersionId: goalId,
  evidence: z.array(GoalEvidenceSchema).max(200),
  unresolvedWork: z.array(goalText).max(100),
  summary: goalText,
});

/** Terminal Goal disposition records the actual human decider. */
export const GoalDispositionSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('cancelled'),
    reason: goalText,
    actorId: UserIdSchema,
    at: z.string(),
  }),
  z.object({
    kind: z.literal('failed'),
    reason: goalText,
    actorId: UserIdSchema,
    at: z.string(),
    unresolvedIds: z.array(z.string()).optional(),
  }),
  z.object({
    kind: z.literal('accepted'),
    candidate: GoalCompletionCandidateSchema,
    pendingRequestId: goalId,
    actorId: UserIdSchema,
    at: z.string(),
  }),
]);

/** Non-secret originating credential identity, retained solely for current authority re-evaluation. */
export const GoalActorContextSchema = z.object({
  userId: UserIdSchema,
  kind: z.enum(['local', 'session', 'token']),
  tokenId: AccessTokenIdSchema.optional(),
  tokenScope: OpenKitAccessTokenScopeSchema.optional(),
  tokenWorkspaceIds: z.array(WorkspaceIdSchema).optional(),
  adminTokenId: AccessTokenIdSchema.optional(),
});

/** Core-owned outcome, intent history, pointers, and the two-field wake marker. */
export const GoalRecordSchema = z.object({
  goalId,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  responsibleUserId: UserIdSchema,
  intent: goalText,
  intentRevision: goalRevision,
  responsibleActorContext: GoalActorContextSchema,
  intentHistory: z.array(
    z.object({ revision: goalRevision, intent: goalText, actorId: UserIdSchema, at: z.string() })
  ),
  proposedPlanVersionId: goalId.nullable(),
  activePlanVersionId: goalId.nullable(),
  stopping: z
    .object({
      reason: goalText,
      actorId: UserIdSchema,
      at: z.string(),
      target_terminal: z.enum(['Completed', 'Failed', 'Cancelled']).optional(),
    })
    .nullable()
    .optional(),
  disposition: GoalDispositionSchema.nullable(),
  changeRevision: goalRevision,
  consideredRevision: goalRevision,
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Desired contribution; observed Task state is projected separately. */
export const GoalCardSchema = z.object({
  cardId: goalId,
  goalId,
  description: goalText,
  priority: z.number().int(),
  revision: goalRevision,
  cancelled: z.boolean(),
  cancellationReason: goalText.nullable(),
  stopping: z
    .object({ reason: goalText, at: z.string(), actorId: UserIdSchema })
    .nullable()
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Immutable commitment bytes and their fixed-format SHA-256 identity. */
export const GoalPlanVersionSchema = z.object({
  planVersionId: goalId,
  goalId,
  sequence: goalRevision,
  bytes: z.string(),
  digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  commitment: GoalCommitmentSchema,
  pendingRequestId: goalId,
  createdAt: z.string(),
});

/** A retained ordinary Task association, with authority at its reservation boundary. */
export const GoalTaskLinkSchema = z.object({
  goalId,
  cardId: goalId,
  threadId: ThreadIdSchema,
  planVersionId: goalId,
  cardRevision: goalRevision,
  /** The intent that the Task was given under. Absent when an older release did not record it. */
  intentRevision: goalRevision.optional(),
});

/** One read journey joins records without creating a second Task lifecycle. */
export const GoalViewSchema = z.object({
  goal: GoalRecordSchema.nullable(),
  cards: z.array(GoalCardSchema),
  versions: z.array(GoalPlanVersionSchema),
  tasks: z.array(
    GoalTaskLinkSchema.extend({
      /** First ordinary Task Turn admission time; a reservation alone supplies no time. */
      admittedAt: z.string().nullable(),
      missing: z.boolean(),
      turns: z.array(
        z.object({ turnId: goalId, status: z.string(), completedAt: z.string().nullable() })
      ),
    })
  ),
  requests: z.array(
    z.object({
      requestId: goalId,
      operation: z.string(),
      state: PendingRequestStateSchema,
      resolution: PendingRequestResolutionSchema.nullable(),
      reason: z.string().nullable(),
      decidingActorId: goalId.nullable(),
      claim: PendingRequestClaimSchema,
      disposition: PendingRequestDispositionSchema.nullable(),
      exactIntent: z.record(z.string(), z.unknown()),
    })
  ),
});

/** Core-owned Goal record type. */
export type GoalRecord = z.infer<typeof GoalRecordSchema>;
/** Desired contribution card type. */
export type GoalCard = z.infer<typeof GoalCardSchema>;
/** Immutable Goal plan version type. */
export type GoalPlanVersion = z.infer<typeof GoalPlanVersionSchema>;
/** Captured Goal completion candidate type. */
export type GoalCompletionCandidate = z.infer<typeof GoalCompletionCandidateSchema>;
/** Joined Goal read projection type. */
export type GoalView = z.infer<typeof GoalViewSchema>;
