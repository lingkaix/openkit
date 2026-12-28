import { z } from 'zod';
import {
  AccessTokenIdSchema,
  AgentIdSchema,
  ArtifactIdSchema,
  ItemIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { TimestampSchema } from '../common/timestamps.js';
import {
  PendingRequestClaimSchema,
  PendingRequestDispositionSchema,
  PendingRequestResolutionSchema,
  PendingRequestStateSchema,
} from '../requests/pending-request.js';
import { OpenKitAccessTokenScopeSchema } from './access-scope.js';
import { ActorRefSchema } from './actor.js';
import { PolicyDelegationV1Schema } from './policy-v1.js';

const goalId = z.string().min(1).max(160);
const goalRevision = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const goalText = z.string().trim().min(1).max(16_000);
const goalLabel = z.string().trim().min(1).max(120);
const sha256Digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
/** Exact Artifact version referenced on a Goal card or review. */
export const GoalPinnedArtifactRefSchema = z.strictObject({
  artifactId: ArtifactIdSchema,
  artifactVersion: z.number().int().positive(),
  digest: sha256Digest,
});

export const GoalTaskRoleSchema = z.enum(['worker', 'reviewer']);

const isoDatetimeWithOffset = z.iso.datetime({ offset: true });
const goalTimestamp = TimestampSchema.refine(
  (value) => isoDatetimeWithOffset.safeParse(value).success,
  'Timestamp must be a valid ISO-8601 datetime with offset.'
);

/** Normalized relative path segments for exclusive card scope declarations (no '.', '..', leading/trailing '/'). */
const normalizedScopePath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.endsWith('/') &&
      !value.includes('\\') &&
      !value.includes('//') &&
      value
        .split('/')
        .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..'),
    'Scope path must be normalized relative POSIX segments.'
  );

/** Exclusive Workspace resource/path scope claimed by a card. */
export const GoalClaimedScopeSchema = z
  .object({
    resourceId: z.string().trim().min(1).max(160),
    path: normalizedScopePath,
  })
  .strict();

/** Convergent Goals end only on human acceptance; continuous Goals run until paused or closed. */
export const GoalModeSchema = z.enum(['convergent', 'continuous']);

/** Per-Goal editable governance settings (enforced controls only; null means no Goal limit). */
export const GoalSettingsSchema = z
  .object({
    maxConcurrentTasks: z.number().int().positive().nullable(),
    approvalPolicy: z
      .object({
        boardChanges: z.enum(['always', 'structural-only', 'coordinator-direct']),
      })
      .strict(),
    maxReturnsBeforeStop: z.number().int().positive().nullable(),
    reviewCadenceSeconds: z.number().int().positive().nullable(),
  })
  .strict();

/**
 * Exact pinned input supplied to a card (point 25): either one exact Artifact version (linked to an
 * accepted upstream card delivery or standalone) or one exact Item of a conversation or card (whose
 * attached Turn files belong to that message). Unknown kinds are refused; no role or version mode.
 */
export const GoalUpstreamInputSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('artifact'),
      sourceCardId: goalId.nullable(),
      sourceDeliveryItemId: ItemIdSchema.nullable(),
      artifactId: ArtifactIdSchema,
      artifactVersion: z.number().int().positive(),
      digest: sha256Digest,
    })
    .strict()
    .superRefine((input, ctx) => {
      if ((input.sourceCardId === null) !== (input.sourceDeliveryItemId === null)) {
        ctx.addIssue({
          code: 'custom',
          path: ['sourceDeliveryItemId'],
          message: 'sourceCardId and sourceDeliveryItemId must either both be set or both be null.',
        });
      }
    }),
  z
    .object({
      kind: z.literal('item'),
      threadId: ThreadIdSchema,
      turnId: TurnIdSchema,
      itemId: ItemIdSchema,
      digest: sha256Digest,
    })
    .strict(),
]);

/** Uniform projected state for an attachment that is no longer readable by the whole Workspace. */
export const GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE = 'This attachment is no longer available';

/** Projected placeholder for an unavailable pinned input, evidence item, or accepted card delivery. */
export const GoalUnavailableAttachmentSchema = z
  .object({
    kind: z.literal('unavailable'),
    message: z.literal(GOAL_ATTACHMENT_UNAVAILABLE_MESSAGE),
  })
  .strict();

/** Read-side card input projection: exact Artifact/Item pin or uniform unavailable state. */
export const GoalProjectedUpstreamInputSchema = z.discriminatedUnion('kind', [
  GoalUpstreamInputSchema.options[0],
  GoalUpstreamInputSchema.options[1],
  GoalUnavailableAttachmentSchema,
]);

/** Explicit acceptance record for a card's exact delivered result at a specific requirementRevision. */
export const GoalAcceptedDeliverySchema = z
  .object({
    itemId: ItemIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    cardRevision: goalRevision,
    requirementRevision: goalRevision,
    resultRefs: z.array(GoalPinnedArtifactRefSchema).max(50),
    acceptedBy: ActorRefSchema,
    acceptedAt: goalTimestamp,
  })
  .strict();

/** Exact owner evidence named by a completion candidate. */
export const GoalEvidenceSchema = z.object({
  kind: z.enum(['item', 'artifact', 'capability-call', 'evidence-bundle', 'knowledge-source']),
  id: goalId,
  digest: sha256Digest,
});

/** Exact accepted card delivery bound into a Goal completion candidate. */
export const GoalAcceptedCardRefSchema = z
  .object({
    cardId: goalId,
    cardRevision: goalRevision,
    requirementRevision: goalRevision,
    deliveryItemId: ItemIdSchema,
  })
  .strict();

/** Captured accept-completion intent; exact accepted card deliveries and unresolved work remain explicit. */
export const GoalCompletionCandidateSchema = z.object({
  intentRevision: goalRevision,
  intent: goalText,
  evidence: z.array(GoalEvidenceSchema).max(200),
  acceptedCards: z.array(GoalAcceptedCardRefSchema),
  unresolvedWork: z.array(goalText),
  summary: goalText,
});

/** Read-side completion candidate projection allowing uniform unavailable attachment placeholders. */
export const GoalProjectedCompletionCandidateSchema = z.object({
  intentRevision: goalRevision,
  intent: goalText,
  evidence: z.array(z.union([GoalEvidenceSchema, GoalUnavailableAttachmentSchema])).max(200),
  acceptedCards: z.array(z.union([GoalAcceptedCardRefSchema, GoalUnavailableAttachmentSchema])),
  unresolvedWork: z.array(goalText),
  summary: goalText,
});

/** Closed system actor used only when offline whole-deployment restore ends an open Goal. */
export const GoalRestoreSystemActorSchema = z
  .object({
    kind: z.literal('system'),
    id: z.literal('openkit-restore'),
    responsibleUserId: z.null(),
  })
  .strict();

/** Stopping metadata for an open Goal; public answers omit internal completion payloads. */
export const GoalStoppingSchema = z.union([
  z.strictObject({
    reason: goalText,
    actorId: UserIdSchema,
    at: goalTimestamp,
    target_terminal: z.enum(['Completed', 'Failed', 'Cancelled']).optional(),
  }),
  z.strictObject({
    reason: z.literal('restored_from_snapshot'),
    actor: GoalRestoreSystemActorSchema,
    at: goalTimestamp,
    target_terminal: z.literal('Failed'),
  }),
]);

/** Terminal Goal disposition records the actual decider, or the closed restore system actor on offline restore failure. */
export const GoalDispositionSchema = z.union([
  z.strictObject({
    kind: z.literal('cancelled'),
    reason: goalText,
    actorId: UserIdSchema,
    at: goalTimestamp,
  }),
  z.strictObject({
    kind: z.literal('failed'),
    reason: goalText,
    actorId: UserIdSchema,
    at: goalTimestamp,
  }),
  z.strictObject({
    kind: z.literal('failed'),
    reason: z.literal('restored_from_snapshot'),
    actor: GoalRestoreSystemActorSchema,
    at: goalTimestamp,
  }),
  z.strictObject({
    kind: z.literal('accepted'),
    candidate: GoalProjectedCompletionCandidateSchema,
    pendingRequestId: goalId,
    actorId: UserIdSchema,
    at: goalTimestamp,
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

/** One historical human intent/delegation revision entry on a Goal. */
export const GoalIntentHistoryEntrySchema = z.object({
  revision: goalRevision,
  intent: goalText,
  actorId: UserIdSchema,
  at: goalTimestamp,
  commandRequestId: RequestIdSchema,
  delegation: PolicyDelegationV1Schema.nullable(),
});

/** Core-owned outcome, intent history, delegation pointer, settings, pause state and wake marker. */
export const GoalRecordSchema = z.object({
  goalId,
  workspaceId: WorkspaceIdSchema,
  threadId: ThreadIdSchema,
  responsibleUserId: UserIdSchema,
  goalMode: GoalModeSchema,
  intent: goalText,
  intentRevision: goalRevision,
  responsibleActorContext: GoalActorContextSchema,
  intentHistory: z.array(GoalIntentHistoryEntrySchema),
  delegationRevision: goalRevision.nullable(),
  settings: GoalSettingsSchema,
  paused: z
    .object({
      reason: goalText,
      actorId: UserIdSchema,
      at: goalTimestamp,
    })
    .strict()
    .nullable(),
  completionEvidence: z.array(goalText).max(100),
  lastCadenceTickAt: goalTimestamp.nullable(),
  stopping: GoalStoppingSchema.nullable().optional(),
  disposition: GoalDispositionSchema.nullable(),
  changeRevision: goalRevision,
  consideredRevision: goalRevision,
  createdAt: goalTimestamp,
  updatedAt: goalTimestamp,
});

/** Decision axis of a card (fixed order; replacement is read from `replacedBy`, never duplicated here). */
export const GoalCardDispositionSchema = z.enum([
  'proposed',
  'backlog',
  'selected',
  'parked',
  'cut',
]);

/** Archive metadata on a card; null means active on the board, non-null means archived (single truth). */
export const GoalCardArchivedSchema = z
  .object({
    reason: goalText.nullable(),
    actorId: UserIdSchema,
    at: goalTimestamp,
  })
  .strict();

/** Shared closed-core invariants for both retained storage and public card projections. */
export function refineGoalCardInvariants(
  card: {
    readonly cardId: string;
    readonly disposition: z.output<typeof GoalCardDispositionSchema>;
    readonly dispositionReason: string | null;
    readonly parentCardId: string | null;
    readonly dependsOn: readonly string[];
    readonly replacedBy: readonly string[];
  },
  ctx: z.RefinementCtx
): void {
  if (
    (card.disposition === 'parked' || card.disposition === 'cut') &&
    card.dispositionReason === null
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['dispositionReason'],
      message: 'Parked and cut cards require a dispositionReason.',
    });
  }
  if (card.parentCardId === card.cardId) {
    ctx.addIssue({
      code: 'custom',
      path: ['parentCardId'],
      message: 'A card cannot be its own parent.',
    });
  }
  if (card.dependsOn.includes(card.cardId)) {
    ctx.addIssue({
      code: 'custom',
      path: ['dependsOn'],
      message: 'A card cannot depend on itself.',
    });
  }
  if (card.replacedBy.includes(card.cardId)) {
    ctx.addIssue({
      code: 'custom',
      path: ['replacedBy'],
      message: 'A card cannot replace itself.',
    });
  }
}

/** Board card stored fact; runtime execution status is derived and never stored. */
export const GoalCardSchema = z
  .object({
    cardId: goalId,
    goalId,
    description: goalText,
    /** Durable editable board order (ascending); survives reorder, restart, copy and restore. */
    boardOrder: z.number().int(),
    revision: goalRevision,
    requirementRevision: goalRevision,
    acceptanceCriteria: z.array(goalText).max(50),
    line: goalLabel.nullable(),
    wave: goalLabel.nullable(),
    /** Searchable cross-cutting labels with no scheduling or authority meaning. */
    labels: z.array(goalLabel).max(20),
    /** Null = active on board; non-null = archived (single archival truth, no duplicate lifecycle enum). */
    archived: GoalCardArchivedSchema.nullable(),
    disposition: GoalCardDispositionSchema,
    dispositionReason: goalText.nullable(),
    /** Optional parent card for context (acyclic tree; does not impose scheduling order). */
    parentCardId: goalId.nullable(),
    /** Acyclic dependency DAG; exact accepted artifact versions are pinned when this card starts. */
    dependsOn: z.array(goalId).max(50),
    /** Acyclic replacement targets when replaced (merge/split/replace derived from committed change batch). */
    replacedBy: z.array(goalId).max(50),
    claimedScopes: z.array(GoalClaimedScopeSchema).max(50),
    startAt: goalTimestamp.nullable(),
    dueAt: goalTimestamp.nullable(),
    dueAtRequired: z.boolean(),
    /** Pinned upstream delivery inputs (linked by sourceCardId+sourceDeliveryItemId) and standalone baseline inputs. */
    upstreamInputs: z.array(GoalProjectedUpstreamInputSchema).max(50),
    acceptedDelivery: GoalAcceptedDeliverySchema.nullable(),
    designatedKnowledgePages: z.array(z.string().trim().min(1).max(512)).max(50),
    stopping: z
      .object({ reason: goalText, at: goalTimestamp, actorId: UserIdSchema })
      .nullable()
      .optional(),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
  })
  .superRefine(refineGoalCardInvariants);

/** Batched board change operation proposed at any time for approval or direct authorized edit. */
export const GoalBoardChangeOpSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('card.create'),
      tempId: goalId.optional(),
      description: goalText,
      boardOrder: z.number().int().optional(),
      acceptanceCriteria: z.array(goalText).max(50).optional(),
      line: goalLabel.nullable().optional(),
      wave: goalLabel.nullable().optional(),
      labels: z.array(goalLabel).max(20).optional(),
      disposition: z.enum(['proposed', 'backlog', 'selected', 'parked']).optional(),
      dispositionReason: goalText.nullable().optional(),
      parentCardId: goalId.nullable().optional(),
      dependsOn: z.array(goalId).max(50).optional(),
      claimedScopes: z.array(GoalClaimedScopeSchema).max(50).optional(),
      startAt: goalTimestamp.nullable().optional(),
      dueAt: goalTimestamp.nullable().optional(),
      dueAtRequired: z.boolean().optional(),
      upstreamInputs: z.array(GoalUpstreamInputSchema).max(50).optional(),
      designatedKnowledgePages: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('card.edit'),
      cardId: goalId,
      expectedRevision: goalRevision,
      description: goalText.optional(),
      boardOrder: z.number().int().optional(),
      acceptanceCriteria: z.array(goalText).max(50).optional(),
      line: goalLabel.nullable().optional(),
      wave: goalLabel.nullable().optional(),
      labels: z.array(goalLabel).max(20).optional(),
      disposition: z.enum(['proposed', 'backlog', 'selected', 'parked']).optional(),
      dispositionReason: goalText.nullable().optional(),
      parentCardId: goalId.nullable().optional(),
      dependsOn: z.array(goalId).max(50).optional(),
      claimedScopes: z.array(GoalClaimedScopeSchema).max(50).optional(),
      startAt: goalTimestamp.nullable().optional(),
      dueAt: goalTimestamp.nullable().optional(),
      dueAtRequired: z.boolean().optional(),
      upstreamInputs: z.array(GoalUpstreamInputSchema).max(50).optional(),
      designatedKnowledgePages: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('card.cut'),
      cardId: goalId,
      expectedRevision: goalRevision,
      reason: goalText,
    })
    .strict(),
  z
    .object({
      op: z.literal('card.replace'),
      sources: z
        .array(
          z
            .object({
              cardId: goalId,
              expectedRevision: goalRevision,
            })
            .strict()
        )
        .min(1)
        .max(50),
      replacementCardIds: z.array(goalId).min(1).max(50),
      reason: goalText.nullable().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('card.archive'),
      cardId: goalId,
      expectedRevision: goalRevision,
      reason: goalText.nullable().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('card.restore'),
      cardId: goalId,
      expectedRevision: goalRevision,
    })
    .strict(),
]);

/** Governed board change proposal stored in pending_requests.governed_intent_json. */
export const GoalBoardChangeProposalSchema = z
  .object({
    operation: z.literal('goal.change.propose'),
    goalId,
    intentRevision: goalRevision,
    summary: goalText,
    operations: z.array(GoalBoardChangeOpSchema).min(1).max(100),
    affectedCardRevisions: z
      .array(z.object({ cardId: goalId, revision: goalRevision }).strict())
      .max(200),
    proposalDigest: sha256Digest,
  })
  .strict();

/** One start on a card, including a continuation in the same Task Thread. */
export const GoalAttemptSchema = z.object({
  turnId: TurnIdSchema,
  continuesTurnId: TurnIdSchema.nullable(),
  dependencies: z
    .array(
      z.strictObject({
        cardId: goalId,
        deliveryItemId: ItemIdSchema,
        digest: sha256Digest,
      })
    )
    .max(50),
  /** Monotonic across all starts on the card, not just new Threads. */
  taskSequence: z.number().int().positive(),
  cardRevision: goalRevision,
  /** The intent that the Task was given under. */
  intentRevision: goalRevision,
  role: GoalTaskRoleSchema,
  deliveryItemId: ItemIdSchema.nullable(),
  requirementRevision: goalRevision,
  cadenceTickAt: goalTimestamp.nullable(),
});

/** The current admission on a Task Thread. Each Turn below retains its own basis. */
export const GoalTaskLinkSchema = GoalAttemptSchema.omit({
  turnId: true,
  continuesTurnId: true,
  dependencies: true,
}).extend({ goalId, cardId: goalId, threadId: ThreadIdSchema });

/** Derived execution status projected from Tasks, Turns, requests and acceptance (never stored). */
export const GoalDerivedCardStatusSchema = z.enum([
  'ready',
  'running',
  'in_review',
  'blocked',
  'done',
]);

/** One projected board issue returned by goal.check and goal.read. */
export const GoalBoardIssueSchema = z
  .object({
    code: z.enum([
      'scope_overlap',
      'dependency_cycle',
      'dependency_missing',
      'dependency_cut_or_replaced',
      'parent_cycle',
      'parent_missing',
      'parent_cut_or_replaced',
      'replacement_cycle',
      'replacement_missing',
      'upstream_changed',
      'ownerless_running',
      'missing_due_at',
      'overdue',
      'stagnation_stopped',
      'delivery_unreadable',
      'no_next_step',
      'delegation_missing_or_expired',
      'waiting_mention',
    ]),
    severity: z.enum(['error', 'warning']),
    cardIds: z.array(goalId),
    message: z.string().min(1),
  })
  .strict();

/** A role stays on the entry even when a different Agent later receives it. */
export const GoalRoleMentionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('goal-holder'),
    })
    .strict(),
  z
    .object({
      kind: z.literal('card-role'),
      cardId: goalId,
      role: z.enum(['holder', 'reviewer']),
    })
    .strict(),
]);

const mentionSource = { itemId: ItemIdSchema, mention: GoalRoleMentionSchema };
const mentionDelivery = z.discriminatedUnion('state', [
  z.strictObject({ ...mentionSource, state: z.enum(['waiting', 'refused', 'unknown']) }),
  z.strictObject({
    ...mentionSource,
    state: z.literal('received'),
    recipientAgentId: AgentIdSchema.optional(),
  }),
]);

/** One read journey joins records without creating a second Task lifecycle. */
export const GoalViewSchema = z.object({
  goal: GoalRecordSchema.nullable(),
  /** Sender-only projection of visible role mentions. A person mention has no receipt. */
  mentionDeliveries: z.array(mentionDelivery).optional(),
  inputsAtRevision: z
    .strictObject({
      cardId: goalId,
      revision: goalRevision,
      upstreamInputs: z.array(GoalProjectedUpstreamInputSchema).max(50),
    })
    .optional(),
  cards: z.array(GoalCardSchema),
  /** Readable human-facing conversation Threads whose parentThreadId is this Goal's Thread. */
  conversationThreadIds: z.array(ThreadIdSchema).optional(),
  tasks: z.array(
    GoalTaskLinkSchema.extend({
      /** First ordinary Task Turn admission time; a reservation alone supplies no time. */
      admittedAt: z.string().nullable(),
      missing: z.boolean(),
      agentId: z.string().min(1).nullable().optional(),
      turns: z.array(
        z.object({
          turnId: goalId,
          status: z.string(),
          completedAt: z.string().nullable(),
          attempt: GoalAttemptSchema.optional(),
          deliveryUnreadable: z.literal(true).optional(),
          delivery: z
            .strictObject({
              itemId: ItemIdSchema,
              digest: sha256Digest,
              resultRefs: z.array(GoalPinnedArtifactRefSchema).max(50),
            })
            .optional(),
        })
      ),
    })
  ),
  requests: z.array(
    z.object({
      requestId: goalId,
      turnId: TurnIdSchema,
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
  board: z
    .object({
      cardStates: z.record(
        z.string(),
        z.object({
          status: GoalDerivedCardStatusSchema,
          /** Derived reasons a card cannot start. */
          blockedReasons: z.array(z.string()),
          returnCount: z.number().int().nonnegative(),
          upstreamChanged: z.boolean(),
        })
      ),
      issues: z.array(GoalBoardIssueSchema),
    })
    .optional(),
});

/** Core-owned Goal record type. */
export type GoalRecord = z.infer<typeof GoalRecordSchema>;
/** Board card type. */
export type GoalCard = z.infer<typeof GoalCardSchema>;
/** Card disposition type. */
export type GoalCardDisposition = z.infer<typeof GoalCardDispositionSchema>;
/** Pinned upstream input type (write/storage). */
export type GoalUpstreamInput = z.infer<typeof GoalUpstreamInputSchema>;
/** Projected upstream input type (read-side, may be unavailable). */
export type GoalProjectedUpstreamInput = z.infer<typeof GoalProjectedUpstreamInputSchema>;
/** Projected unavailable attachment placeholder type. */
export type GoalUnavailableAttachment = z.infer<typeof GoalUnavailableAttachmentSchema>;
/** Accepted card completion ref type. */
export type GoalAcceptedCardRef = z.infer<typeof GoalAcceptedCardRefSchema>;
/** Editable Goal settings type. */
export type GoalSettings = z.infer<typeof GoalSettingsSchema>;
/** Claimed exclusive scope type. */
export type GoalClaimedScope = z.infer<typeof GoalClaimedScopeSchema>;
/** Goal delegation statement type (directly reuses PolicyDelegationV1Schema). */
export type GoalDelegationRecord = z.infer<typeof PolicyDelegationV1Schema>;
/** Board change operation type. */
export type GoalBoardChangeOp = z.infer<typeof GoalBoardChangeOpSchema>;
/** Board change proposal type. */
export type GoalBoardChangeProposal = z.infer<typeof GoalBoardChangeProposalSchema>;
/** Captured Goal completion candidate type (write/storage). */
export type GoalCompletionCandidate = z.infer<typeof GoalCompletionCandidateSchema>;
/** Projected Goal completion candidate type (read-side). */
export type GoalProjectedCompletionCandidate = z.infer<
  typeof GoalProjectedCompletionCandidateSchema
>;
/** Derived board issue type. */
export type GoalBoardIssue = z.infer<typeof GoalBoardIssueSchema>;
/** Joined Goal read projection type. */
export type GoalView = z.infer<typeof GoalViewSchema>;

/** Keep unused imports referenced when extending schema references. */
export type _GoalArtifactId = z.infer<typeof ArtifactIdSchema>;
export type _GoalTurnId = z.infer<typeof TurnIdSchema>;
