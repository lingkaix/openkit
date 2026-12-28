/** Retained v1 owns these payload fields independently of release-coupled Item projections. */
import {
  AgentIdSchema,
  ArtifactIdSchema,
  AutomationIdSchema,
  GoalBoardChangeAuditSchema,
  GoalEntryPayloadSchema,
  GoalHandoffPayloadSchema,
  GoalWakeTickPayloadSchema,
  ItemIdSchema,
  KnowledgeEntryIdSchema,
  PresentationIdSchema,
  ThreadIdSchema,
  TimestampSchema,
  TurnIdSchema,
  UserIdSchema,
  UserInputRequestIdSchema,
  WorkspaceIdSchema,
} from '@openkit/protocol';
import { z } from 'zod';
import { StoredWorkOwnerV1Schema } from './retained-work-metadata-v1.js';

/** Fixed retained attribution keeps its accountability branches and permits descriptive annotations. */
const UserActorRefSchema = z.object({ kind: z.literal('user'), id: UserIdSchema });
const RetainedActorRefSchema = z.union([
  UserActorRefSchema,
  z.object({
    kind: z.enum(['agent', 'integration', 'system']),
    id: z.string().min(1),
    responsibleUserId: UserIdSchema.nullable(),
  }),
  z.object({
    kind: z.literal('automation'),
    id: AutomationIdSchema,
    responsibleUserId: UserIdSchema.nullable(),
  }),
]);

/** Completed delivery belongs to the original instruction Item, independently of command-log expiry. */
export const StoredTaskSteerDispositionV1Schema = z
  .object({
    inputHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    disposition: z.enum(['accepted', 'refused', 'unknown']),
    reason: z.string().max(512).nullable(),
    refusal: z
      .object({
        code: z.string().min(1).max(128),
        status: z.number().int().min(400).max(599),
        message: z.string().min(1).max(512),
      })
      .strict()
      .optional(),
    operationId: z.string().min(1).max(128),
    executionId: z.string().min(1).max(128),
  })
  .strict();
export type TaskSteerDisposition = z.infer<typeof StoredTaskSteerDispositionV1Schema>;
/** Frozen known-core reader permits descriptive additions, unlike the closed current writer. */
export const StoredTaskSteerDispositionV1ReaderSchema = StoredTaskSteerDispositionV1Schema.extend({
  refusal: StoredTaskSteerDispositionV1Schema.shape.refusal.unwrap().strip().optional(),
}).strip();

/**
 * The one delivery of an instruction to a running Worker, stored before Core contacts the Worker. It
 * names the exact command, so that evidence that arrives later can be matched to this instruction.
 */
export const StoredTaskSteerDeliveryV1Schema = z
  .object({
    /** The private command, and its place in the order of the commands of one Harness instance. */
    operationId: z.string().min(1).max(128),
    harnessInstanceId: z.string().min(1).max(128),
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    /** The execution attempt of the addressed Turn. */
    executionId: z.string().min(1).max(128),
    /** SHA-256 of the exact text. */
    inputDigest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type TaskSteerDelivery = z.infer<typeof StoredTaskSteerDeliveryV1Schema>;

/**
 * What the Worker Harness reported about the command that carried an instruction. It is a fact of its
 * own: `steerDisposition` keeps the answer to the person, which can be older than this report.
 */
export const StoredTaskSteerReportV1Schema = z
  .object({
    /** SHA-256 of the canonical result envelope, so that the same report is known again. */
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    disposition: z.enum(['succeeded', 'refused', 'unknown']),
    /** The code of the Harness for a refusal or an unknown end. */
    reasonCode: z.string().min(1).max(128).optional(),
    exhaustedBound: z.string().min(1).max(128).optional(),
    /** Present when it came after the answer to the person. Otherwise it is what the answer rests on. */
    isLate: z.literal(true).optional(),
  })
  .strict();
export type TaskSteerReport = z.infer<typeof StoredTaskSteerReportV1Schema>;

/** Native maintenance result stored on a Status Item, independent of its current API projection. */
const KnowledgeMaintenanceOutcomeSchema = z
  .object({
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    outcome: z.enum(['published', 'review-required', 'no-change', 'skipped', 'failed']),
    notebookRevision: z.string().min(1),
    candidateRevision: z.string().min(1).optional(),
    proposalId: z.string().min(1).optional(),
    versionNumber: z.number().int().min(1).optional(),
    summary: z.string().min(1),
  })
  .strict();

/**
 * Closed lifecycle states shared by all turn item records.
 */
const ItemStatusSchema = z.enum(['in_progress', 'completed', 'failed', 'declined']);

// A denial is a definitive result. Keep declined in the revision and seal it via I1.
export const retainedItemState = {
  in_progress: 'Open',
  completed: 'Complete',
  declined: 'Complete',
  failed: 'Incomplete',
} as const satisfies Record<z.infer<typeof ItemStatusSchema>, 'Open' | 'Complete' | 'Incomplete'>;

const BaseItemSchema = z.object({
  id: ItemIdSchema,
  owner: StoredWorkOwnerV1Schema,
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
const UserMessageItemSchema = BaseItemSchema.extend({
  type: z.literal('user-message'),
  actor: RetainedActorRefSchema,
  // Turn attachments and Artifact references are verified at submission.
  text: z.string(),
});

/**
 * Assistant message item. The initial text may be empty while deltas stream in.
 */
const AssistantMessageItemSchema = BaseItemSchema.extend({
  type: z.literal('assistant-message'),
  text: z.string(),
});

/** Exact canonical prefix covered by one internal continuation summary. */
const ContextSummarySourceRangeSchema = z.object({
  firstItemId: ItemIdSchema,
  lastItemId: ItemIdSchema,
  itemCount: z.number().int().positive(),
  sourceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  evidenceDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});

/** Completed untrusted continuation text; exact source history remains canonical and retrievable. */
const ContextSummaryItemSchema = BaseItemSchema.extend({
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
const ReasoningItemSchema = BaseItemSchema.extend({
  type: z.literal('reasoning'),
  summary: z.array(z.string()),
  content: z.array(z.string()),
});

/**
 * Timeline entry that references a durable artifact.
 */
const ArtifactReferenceItemSchema = BaseItemSchema.extend({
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
const CommandExecutionItemSchema = BaseItemSchema.extend({
  type: z.literal('command-execution'),
  command: z.string().min(1),
  cwd: z.string().min(1),
  /**
   * Canonical accumulated command output.
   *
   * `item-delta` events with `deltaKind: 'output-delta'` append their string `delta` value to this snapshot while the command is running. At `item-completed` time, this full snapshot is the source of truth.
   */
  output: z.string(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

/**
 * Product-visible approval request item.
 */
const ApprovalRequestItemSchema = BaseItemSchema.extend({
  type: z.literal('approval-request'),
  approvalRequestId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  kind: z.enum(['permission', 'destructive-action']),
});

/**
 * Product-visible approval decision item. The only system actor is the repository-push policy grant.
 */
const StoredApprovalDecisionItemV1Schema = BaseItemSchema.extend({
  type: z.literal('approval-decision'),
  actor: z.union([
    UserActorRefSchema.strip(),
    z
      .object({
        kind: z.literal('system'),
        id: z.literal('nanocore-repo-push-policy'),
        responsibleUserId: z.null(),
      })
      .strip(),
  ]),
  causationId: z.string().min(1),
  approvalRequestId: z.string().min(1),
  decision: z.enum(['granted', 'denied']),
  decidedAt: TimestampSchema,
}).refine(isPermittedStoredApprovalDecisionV1, {
  message: 'A system approval decision must be a repository-push policy grant.',
});

/** Retained system approval attribution can only describe the existing repository-push policy grant. */
function isPermittedStoredApprovalDecisionV1(item: {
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
const UserInputQuestionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().min(1),
});

/**
 * Agent question embedded in a product-visible user-input request item.
 */
const UserInputQuestionSchema = z.object({
  id: z.string().min(1),
  header: z.string().min(1),
  question: z.string().min(1),
  options: z.array(UserInputQuestionOptionSchema).nullable(),
  isOther: z.boolean(),
  isSecret: z.boolean(),
});

/** Exact work selected by a human answer; this never grants execution or disclosure authority. */
const AssistantHandoffSchema = z.discriminatedUnion('kind', [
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

/**
 * Product-visible agent question request item.
 *
 * Separate request/response item types keep question handling explicit instead of overloading approvals. The request does not pause the raising Turn.
 */
const UserInputRequestItemSchema = BaseItemSchema.extend({
  type: z.literal('user-input-request'),
  responsibleUserId: UserIdSchema,
  userInputRequestId: UserInputRequestIdSchema,
  prompt: z.string().min(1),
  questions: z.array(UserInputQuestionSchema).min(1),
  assistantHandoff: AssistantHandoffSchema.optional(),
});

/**
 * Product-visible agent question response item.
 */
const UserInputResponseItemSchema = BaseItemSchema.extend({
  type: z.literal('user-input-response'),
  actor: UserActorRefSchema.strip(),
  causationId: z.string().min(1),
  userInputRequestId: UserInputRequestIdSchema,
  answers: z.record(z.string().min(1), z.tuple([z.string().min(1)])),
  answeredAt: TimestampSchema,
});

/**
 * Product-visible summary of a file change.
 */
const FileChangeItemSchema = BaseItemSchema.extend({
  type: z.literal('file-change'),
  path: z.string().min(1),
  changeKind: z.enum(['created', 'modified', 'deleted']),
});

/**
 * Product-visible summary of an MCP/external tool call.
 */
const ToolCallItemSchema = BaseItemSchema.extend({
  type: z.literal('tool-call'),
  tool: z.string().min(1),
  server: z.string().min(1).nullable(),
  arguments: z.record(z.string(), z.unknown()).nullable(),
  result: z.string().nullable(),
  error: z.string().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});

const KNOWN_GOAL_ENTRY_KINDS = new Set(['note', 'decision', 'review', 'measurement', 'summary']);

/**
 * Retained Goal entry reader fails closed on unrecognized future kinds (e.g. future sealed entries):
 * body and extra payload are withheld and the entry decodes as `kind: 'unknown'` so readers show
 * "cannot be read by this version" and never treat it as a decision or disclosable text.
 */
const StoredGoalEntryV1Schema = z.preprocess((value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const rawKind = record.kind;
    if (
      typeof rawKind === 'string' &&
      !KNOWN_GOAL_ENTRY_KINDS.has(rawKind) &&
      rawKind !== 'unknown'
    ) {
      return {
        goalId: record.goalId,
        cardId: record.cardId ?? null,
        cardRevision: record.cardRevision ?? null,
        kind: 'unknown',
        unknownKind: rawKind,
      };
    }
  }
  return value;
}, GoalEntryPayloadSchema);

/**
 * Handoff between agents.
 */
const AgentHandoffItemSchema = BaseItemSchema.extend({
  type: z.literal('agent-handoff'),
  fromAgentId: AgentIdSchema,
  toAgentId: AgentIdSchema,
  reason: z.string().nullable(),
  goalHandoff: GoalHandoffPayloadSchema.optional(),
});

function scrubUnknownGoalEntryStatusItem(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.type === 'status') {
      const goalEntry = record.goalEntry;
      if (goalEntry && typeof goalEntry === 'object' && !Array.isArray(goalEntry)) {
        const rawKind = (goalEntry as Record<string, unknown>).kind;
        if (
          typeof rawKind === 'string' &&
          !KNOWN_GOAL_ENTRY_KINDS.has(rawKind) &&
          rawKind !== 'unknown'
        ) {
          return {
            ...record,
            title: 'Goal entry (unsupported version)',
            summary: 'This entry cannot be read by this version.',
            goalEntry: {
              goalId: (goalEntry as Record<string, unknown>).goalId,
              cardId: (goalEntry as Record<string, unknown>).cardId ?? null,
              cardRevision: (goalEntry as Record<string, unknown>).cardRevision ?? null,
              kind: 'unknown',
              unknownKind: rawKind,
            },
          };
        }
      }
    }
  }
  return value;
}

/**
 * Product-visible status item for bounded progress and state transitions.
 * When `goalEntry.kind` is unrecognized by this version, BOTH the inner `goalEntry` AND outer
 * `title`/`summary` are scrubbed fail-closed via `scrubUnknownGoalEntryStatusItem`.
 */
const StatusItemSchema = BaseItemSchema.extend({
  /** Actual native result, never model-authored authority; the existing command receipt points to this Turn. */
  knowledgeMaintenanceResult: KnowledgeMaintenanceOutcomeSchema.optional(),
  goalEntry: StoredGoalEntryV1Schema.optional(),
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
const PlanItemStepSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(['pending', 'in_progress', 'completed', 'blocked']),
});

/**
 * Product-visible plan item for reviewable agent intent without runtime payloads.
 */
const PlanItemSchema = BaseItemSchema.extend({
  type: z.literal('plan'),
  title: z.string().min(1),
  summary: z.string().min(1).nullable(),
  steps: z.array(PlanItemStepSchema),
});

/**
 * Product-visible knowledge context injected into a turn.
 */
const KnowledgeInjectionItemSchema = BaseItemSchema.extend({
  type: z.literal('knowledge-injection'),
  summary: z.string().min(1),
  knowledgeEntryIds: z.array(KnowledgeEntryIdSchema),
  policySummary: z.string().min(1).nullable(),
});

/**
 * Thread Item that references one immutable Generative UI presentation.
 */
const GenerativeUiReferenceItemSchema = BaseItemSchema.extend({
  type: z.literal('generative-ui-reference'),
  presentationId: PresentationIdSchema,
  title: z.string().min(1),
  fallbackText: z.string().min(1),
});

/** Fixed retained Item revision format; wire-only Item changes do not alter v1 decoding. */
const StoredItemPayloadV1UnionSchema = z.discriminatedUnion('type', [
  UserMessageItemSchema,
  AssistantMessageItemSchema,
  ContextSummaryItemSchema,
  ReasoningItemSchema,
  ArtifactReferenceItemSchema,
  CommandExecutionItemSchema,
  ApprovalRequestItemSchema,
  StoredApprovalDecisionItemV1Schema,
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

export const StoredItemPayloadV1Schema = z.preprocess(
  scrubUnknownGoalEntryStatusItem,
  StoredItemPayloadV1UnionSchema
);
