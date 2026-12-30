import { z } from 'zod';
import { deriveEntityId, type EntityId } from '../common/entity-id.js';
import {
  AgentIdSchema,
  ArtifactIdSchema,
  ItemIdSchema,
  KnowledgeEntryIdSchema,
  PresentationIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  UserIdSchema,
  UserInputRequestIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import { TimestampSchema } from '../common/timestamps.js';
import { ActorRefSchema, UserActorRefSchema } from './actor.js';
import {
  GoalBoardChangeOpSchema,
  GoalPinnedArtifactRefSchema,
  GoalRoleMentionSchema,
  GoalTaskRoleSchema,
} from './goal-records.js';
import { RetainedKnowledgeMaintenanceOutcomeSchema } from './knowledge-notebook.js';
import { WorkOwnerSchema } from './work-owner.js';

/**
 * Closed lifecycle states shared by all turn item records.
 */
export const ItemStatusSchema = z.enum(['in_progress', 'completed', 'failed', 'declined']);

/**
 * Closed item type values shared by turn item records and item-delta validation.
 */
export const ItemTypeSchema = z.enum([
  'user-message',
  'assistant-message',
  'context-summary',
  'reasoning',
  'artifact-reference',
  'command-execution',
  'approval-request',
  'approval-decision',
  'user-input-request',
  'user-input-response',
  'file-change',
  'tool-call',
  'agent-handoff',
  'status',
  'plan',
  'knowledge-injection',
  'generative-ui-reference',
]);

/**
 * Closed lifecycle state for a turn item record.
 */
export type ItemStatus = z.infer<typeof ItemStatusSchema>;

/**
 * Closed type value for a turn item record.
 */
export type ItemType = z.infer<typeof ItemTypeSchema>;

const BaseItemSchema = z.object({
  id: ItemIdSchema,
  owner: WorkOwnerSchema,
  workspaceId: z.never().optional(),
  threadId: ThreadIdSchema,
  turnId: TurnIdSchema,
  /** Core receiving-boundary fact; historical absence remains unknown, never Core. */
  ingress: z
    .enum(['api', 'remote-mcp', 'channel', 'provider', 'tool', 'import', 'core'])
    .optional(),
  status: ItemStatusSchema,
  parentItemId: ItemIdSchema.nullable().optional(),
  causationId: z.string().min(1).nullable().optional(),
  createdAt: TimestampSchema,
  completedAt: TimestampSchema.nullable(),
});

/**
 * User message item.
 */
export const UserMessageItemSchema = BaseItemSchema.extend({
  type: z.literal('user-message'),
  actor: ActorRefSchema,
  // Turn attachments and Artifact references are verified at submission.
  text: z.string(),
});

/**
 * Assistant message item. The initial text may be empty while deltas stream in.
 */
export const AssistantMessageItemSchema = BaseItemSchema.extend({
  type: z.literal('assistant-message'),
  text: z.string(),
});

/** Exact canonical prefix covered by one internal continuation summary. */
export const ContextSummarySourceRangeSchema = z.object({
  firstItemId: ItemIdSchema,
  lastItemId: ItemIdSchema,
  itemCount: z.number().int().positive(),
  sourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  evidenceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** Completed untrusted continuation text; exact source history remains canonical and retrievable. */
export const ContextSummaryItemSchema = BaseItemSchema.extend({
  type: z.literal('context-summary'),
  strategy: z.enum(['rolling', 'compaction']),
  logicalModelId: z.string().min(1),
  status: z.literal('completed'),
  text: z
    .string()
    .min(1)
    .max(65_536)
    .refine((text) => new TextEncoder().encode(text).byteLength <= 65_536, {
      message: 'Continuation summary exceeds its UTF-8 byte bound.',
    }),
  completedAt: TimestampSchema,
  environmentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  sourceRange: ContextSummarySourceRangeSchema,
  previousSummary: z
    .object({
      itemId: ItemIdSchema,
      digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    })
    .optional(),
});

/**
 * Reasoning/progress note item.
 */
export const ReasoningItemSchema = BaseItemSchema.extend({
  type: z.literal('reasoning'),
  summary: z.array(z.string()),
  content: z.array(z.string()),
});

/**
 * Timeline entry that references a durable artifact.
 */
export const ArtifactReferenceItemSchema = BaseItemSchema.extend({
  type: z.literal('artifact-reference'),
  artifactId: ArtifactIdSchema,
  artifactVersion: z.number().int().positive(),
  lastMutationRequestId: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().nullable(),
});

/**
 * Product-visible summary of a command execution.
 */
export const CommandExecutionItemSchema = BaseItemSchema.extend({
  type: z.literal('command-execution'),
  command: z.string().min(1),
  cwd: z.string().min(1),
  /**
   * Canonical accumulated command output.
   *
   * `item-delta` events with `deltaKind: 'output-delta'` append their string
   * `delta` value to this snapshot while the command is running. At
   * `item-completed` time, this full snapshot is the source of truth.
   */
  output: z.string(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

/**
 * Product-visible approval request item.
 */
export const ApprovalRequestItemSchema = BaseItemSchema.extend({
  type: z.literal('approval-request'),
  approvalRequestId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  kind: z.enum(['permission', 'destructive-action']),
});

/**
 * Product-visible approval decision item. The only system actor is the repository-push policy grant.
 */
export const ApprovalDecisionItemSchema = BaseItemSchema.extend({
  type: z.literal('approval-decision'),
  actor: z.union([
    UserActorRefSchema,
    z
      .object({
        kind: z.literal('system'),
        id: z.literal('nanocore-repo-push-policy'),
        responsibleUserId: z.null(),
      })
      .strict(),
  ]),
  causationId: z.string().min(1),
  approvalRequestId: z.string().min(1),
  decision: z.enum(['granted', 'denied']),
  decidedAt: TimestampSchema,
}).refine(isPermittedApprovalDecision, {
  message: 'A system approval decision must be a repository-push policy grant.',
});

/** Preserves the closed historical system-grant rule for every Item owner. */
function isPermittedApprovalDecision(item: {
  actor: { kind: string; id: string };
  decision: string;
}): boolean {
  return (
    item.actor.kind === 'user' ||
    (item.actor.id === 'nanocore-repo-push-policy' && item.decision === 'granted')
  );
}

/**
 * Selectable option attached to one agent user-input question.
 */
export const UserInputQuestionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().min(1),
});

/**
 * Agent question embedded in a product-visible user-input request item.
 */
export const UserInputQuestionSchema = z.object({
  id: z.string().min(1),
  header: z.string().min(1),
  question: z.string().min(1),
  options: z.array(UserInputQuestionOptionSchema).nullable(),
  isOther: z.boolean(),
  isSecret: z.boolean(),
});

/** Exact work selected by a human answer; this never grants execution or disclosure authority. */
export const AssistantHandoffSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('task'),
      targetWorkspaceId: WorkspaceIdSchema,
      input: z.string().min(1).max(65536),
      agentId: z.string().min(1).optional(),
      modelId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('goal'),
      targetWorkspaceId: WorkspaceIdSchema,
      intent: z.string().min(1).max(65536),
    })
    .strict(),
]);

/** Immutable selected work carried by the existing pending request owner. */
export type AssistantHandoff = z.infer<typeof AssistantHandoffSchema>;

/**
 * The Thread of the Task that a confirmed proposal starts. It follows from the request that the person
 * confirmed, so Core starts the Task once, and a client can ask Core for exactly this Thread. Stored
 * Threads have this ID: it must not change.
 */
export function assistantHandoffTaskThreadId(requestId: string): EntityId<'th'> {
  return deriveEntityId('th', ['assistant-handoff', requestId]);
}

/**
 * Product-visible agent question request item.
 *
 * Separate request/response item types keep question handling explicit instead of overloading
 * approvals. The request does not pause the raising Turn.
 */
export const UserInputRequestItemSchema = BaseItemSchema.extend({
  type: z.literal('user-input-request'),
  responsibleUserId: UserIdSchema,
  userInputRequestId: UserInputRequestIdSchema,
  prompt: z.string().min(1),
  questions: z.array(UserInputQuestionSchema).min(1),
  assistantHandoff: AssistantHandoffSchema.optional(),
});

/** Each new question needs its own answer slot. Retained Items can still show ambiguous fields. */
export const UserInputQuestionsSchema = UserInputRequestItemSchema.shape.questions.refine(
  (questions) => new Set(questions.map(({ id }) => id)).size === questions.length,
  'Question IDs must be unique within a request.'
);

/**
 * Product-visible agent question response item.
 */
export const UserInputResponseItemSchema = BaseItemSchema.extend({
  type: z.literal('user-input-response'),
  actor: UserActorRefSchema,
  causationId: z.string().min(1),
  userInputRequestId: UserInputRequestIdSchema,
  answers: z.record(z.string().min(1), z.tuple([z.string().min(1)])),
  answeredAt: TimestampSchema,
});

/**
 * Product-visible summary of a file change.
 */
export const FileChangeItemSchema = BaseItemSchema.extend({
  type: z.literal('file-change'),
  path: z.string().min(1),
  changeKind: z.enum(['created', 'modified', 'deleted']),
});

/**
 * Product-visible summary of an MCP/external tool call.
 */
export const ToolCallItemSchema = BaseItemSchema.extend({
  type: z.literal('tool-call'),
  tool: z.string().min(1),
  server: z.string().min(1).nullable(),
  arguments: z.record(z.string(), z.unknown()).nullable(),
  result: z.string().nullable(),
  error: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

export { GoalPinnedArtifactRefSchema, GoalTaskRoleSchema };

const GoalEntryIdSchema = z.string().min(1).max(160);
const GoalEntryRevisionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const GoalEntryDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const GoalEntryTextSchema = z.string().trim().min(1).max(16_000);

/** Stable mention target: Goal holder, a card role, or a person — never a transient agent instance. */
export const GoalMentionTargetSchema = z.discriminatedUnion('kind', [
  ...GoalRoleMentionSchema.options,
  z
    .object({
      kind: z.literal('person'),
      userId: UserIdSchema,
    })
    .strict(),
]);

/** Structured Goal handoff context carried on an agent-handoff Item. */
export const GoalHandoffPayloadSchema = z
  .object({
    /** The receiving Turn identifies the exact start; a handoff is not a delivery. */
    turnId: TurnIdSchema,
  })
  .strict();

const goalEntryBase = {
  author: ActorRefSchema,
  goalId: GoalEntryIdSchema,
  cardId: GoalEntryIdSchema.nullable(),
  cardRevision: GoalEntryRevisionSchema.nullable(),
  mentions: z.array(GoalMentionTargetSchema).max(20).optional(),
  referencedCardIds: z.array(GoalEntryIdSchema).max(50).optional(),
};

/** Closed five structured Goal entry kinds plus fail-closed unknown placeholder on read. */
export const GoalEntryPayloadSchema = z
  .discriminatedUnion('kind', [
    z
      .object({
        ...goalEntryBase,
        kind: z.literal('note'),
        body: GoalEntryTextSchema,
      })
      .strict(),
    z
      .object({
        ...goalEntryBase,
        kind: z.literal('decision'),
        scope: z.enum(['card', 'line', 'goal']),
        line: z.string().trim().min(1).max(120).nullable().optional(),
        body: GoalEntryTextSchema,
        rationale: z.string().trim().min(1).max(8_000),
        replacesItemId: ItemIdSchema.nullable(),
      })
      .strict(),
    z
      .object({
        ...goalEntryBase,
        kind: z.literal('review'),
        changeRevision: GoalEntryRevisionSchema,
        outcome: z.enum(['accept', 'reject', 'request-changes', 'finding']),
        category: z.string().trim().min(1).max(120).nullable(),
        /** Card requirementRevision that this review verdict evaluates (prevents cross-requirement drift). */
        requirementRevision: GoalEntryRevisionSchema.nullable(),
        deliveryItemId: ItemIdSchema.nullable(),
        deliveryDigest: GoalEntryDigestSchema.nullable(),
        artifactRefs: z.array(GoalPinnedArtifactRefSchema).max(50).optional(),
        body: GoalEntryTextSchema,
      })
      .strict(),
    z
      .object({
        ...goalEntryBase,
        kind: z.literal('measurement'),
        metric: z.string().trim().min(1).max(160),
        value: z.number().finite(),
        unit: z.string().trim().min(1).max(64),
        body: z.string().trim().min(1).max(4_000).optional(),
      })
      .strict(),
    z
      .object({
        author: ActorRefSchema,
        goalId: GoalEntryIdSchema,
        cardId: GoalEntryIdSchema,
        cardRevision: GoalEntryRevisionSchema,
        requirementRevision: GoalEntryRevisionSchema,
        /** Monotonic per-card node sequence assigned by Goals in tx; orders summaries across Threads without clocks. */
        nodeOrder: z.number().int().positive(),
        /** Monotonic Task sequence on this card (0 when authored on the Goal Thread). */
        taskSequence: z.number().int().nonnegative(),
        supersedesItemId: ItemIdSchema.nullable(),
        body: GoalEntryTextSchema,
        mentions: z.array(GoalMentionTargetSchema).max(20).optional(),
        referencedCardIds: z.array(GoalEntryIdSchema).max(50).optional(),
        kind: z.literal('summary'),
      })
      .strict(),
    z
      .object({
        goalId: GoalEntryIdSchema,
        cardId: GoalEntryIdSchema.nullable(),
        cardRevision: GoalEntryRevisionSchema.nullable(),
        kind: z.literal('unknown'),
        unknownKind: z.string().min(1).max(160),
      })
      .strict(),
  ])
  .superRefine((entry, ctx) => {
    if (entry.kind === 'decision') {
      if (entry.scope === 'line' && !entry.line) {
        ctx.addIssue({
          code: 'custom',
          path: ['line'],
          message: 'A line-scoped decision requires a non-empty line.',
        });
      }
      if (entry.scope === 'card' && entry.cardId === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['cardId'],
          message: 'A card-scoped decision requires a cardId.',
        });
      }
    }
    if (entry.kind === 'review' && entry.outcome !== 'finding') {
      if (entry.cardId === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['cardId'],
          message: 'A formal review verdict requires a cardId.',
        });
      }
      if (entry.deliveryItemId === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['deliveryItemId'],
          message: 'A formal review verdict requires a deliveryItemId.',
        });
      }
      if (entry.deliveryDigest === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['deliveryDigest'],
          message: 'A formal review requires an exact delivery digest.',
        });
      }
      if (entry.requirementRevision === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['requirementRevision'],
          message: 'A formal review verdict requires requirementRevision.',
        });
      }
    }
  });

/** The reviewer selects a delivery. Core resolves its requirement and Artifact versions. */
const [note, decision, review, measurement, summary] = GoalEntryPayloadSchema.options;
export const GoalEntryCommandSchema = z.discriminatedUnion('kind', [
  note.omit({ author: true }),
  decision.omit({ author: true }),
  review.omit({
    author: true,
    changeRevision: true,
    requirementRevision: true,
    artifactRefs: true,
  }),
  measurement.omit({ author: true }),
  summary.omit({ author: true }),
]);

// Exact inputs stay on the protected card revision, never in the shared Thread.
const [create, edit, cut, replace, archive, restore] = GoalBoardChangeOpSchema.options;
const boardAuditOperation = z.discriminatedUnion('op', [
  create.omit({ upstreamInputs: true }).extend({ cardId: GoalEntryIdSchema.optional() }),
  edit.omit({ upstreamInputs: true }),
  cut,
  replace,
  archive,
  restore,
]);

/** Durable planning-history record written on a Goal Thread Status Item for every committed board change. */
export const GoalBoardChangeAuditSchema = z
  .object({
    goalId: GoalEntryIdSchema,
    intentRevision: GoalEntryRevisionSchema,
    changeRevision: GoalEntryRevisionSchema,
    summary: GoalEntryTextSchema,
    actorId: UserIdSchema,
    operations: z.array(boardAuditOperation).min(1).max(100),
    affectedCardRevisions: z
      .array(
        z
          .object({
            cardId: GoalEntryIdSchema,
            revision: GoalEntryRevisionSchema,
          })
          .strict()
      )
      .max(200),
    assignedCardIds: z.record(z.string(), GoalEntryIdSchema),
  })
  .strict();

/** Periodic scan and wake metadata carried on a Coordinator wake Status Item. */
export const GoalWakeTickPayloadSchema = z
  .object({
    goalId: GoalEntryIdSchema,
    cadenceTickAt: TimestampSchema.nullable(),
    missedTicks: z.number().int().nonnegative(),
    reasons: z.array(z.string().min(1).max(160)).max(32),
  })
  .strict();

/**
 * Handoff between agents.
 */
export const AgentHandoffItemSchema = BaseItemSchema.extend({
  type: z.literal('agent-handoff'),
  fromAgentId: AgentIdSchema,
  toAgentId: AgentIdSchema,
  reason: z.string().nullable(),
  goalHandoff: GoalHandoffPayloadSchema.optional(),
});

/**
 * Product-visible status item for bounded progress and state transitions.
 */
export const StatusItemSchema = BaseItemSchema.extend({
  /** Actual native result, never model-authored authority; the existing command receipt points to this Turn. */
  knowledgeMaintenanceResult: RetainedKnowledgeMaintenanceOutcomeSchema.optional(),
  goalEntry: GoalEntryPayloadSchema.optional(),
  goalBoardChange: GoalBoardChangeAuditSchema.optional(),
  goalWakeTick: GoalWakeTickPayloadSchema.optional(),
  type: z.literal('status'),
  level: z.enum(['info', 'warning', 'error']),
  title: z.string().min(1),
  summary: z.string().min(1).nullable(),
});

/**
 * Stable step state for a lightweight plan item.
 */
export const PlanItemStepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'completed', 'blocked']),
});

/**
 * Product-visible plan item for reviewable agent intent without runtime payloads.
 */
export const PlanItemSchema = BaseItemSchema.extend({
  type: z.literal('plan'),
  title: z.string().min(1),
  summary: z.string().min(1).nullable(),
  steps: z.array(PlanItemStepSchema),
});

/**
 * Product-visible knowledge context injected into a turn.
 */
export const KnowledgeInjectionItemSchema = BaseItemSchema.extend({
  type: z.literal('knowledge-injection'),
  summary: z.string().min(1),
  knowledgeEntryIds: z.array(KnowledgeEntryIdSchema),
  policySummary: z.string().min(1).nullable(),
});

/**
 * Thread Item that references one immutable Generative UI presentation.
 */
export const GenerativeUiReferenceItemSchema = BaseItemSchema.extend({
  type: z.literal('generative-ui-reference'),
  presentationId: PresentationIdSchema,
  title: z.string().min(1),
  fallbackText: z.string().min(1),
});

/**
 * Item union for turn streams.
 */
export const ItemSchema = z.discriminatedUnion('type', [
  UserMessageItemSchema,
  AssistantMessageItemSchema,
  ContextSummaryItemSchema,
  ReasoningItemSchema,
  ArtifactReferenceItemSchema,
  CommandExecutionItemSchema,
  ApprovalRequestItemSchema,
  ApprovalDecisionItemSchema,
  UserInputRequestItemSchema,
  UserInputResponseItemSchema,
  FileChangeItemSchema,
  ToolCallItemSchema,
  AgentHandoffItemSchema,
  StatusItemSchema,
  PlanItemSchema,
  KnowledgeInjectionItemSchema,
  GenerativeUiReferenceItemSchema,
]);

/** Item union for turn streams. */
export type Item = z.infer<typeof ItemSchema>;
